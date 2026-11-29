import { aggregateSteps, stepRates, stepTokens } from '../shared/metrics';
import { measure } from '../shared/coverage';
import { decodeCursor, encodeCursor } from '../shared/cursors';
import { collectTree } from '../shared/tree';
import { assignTurn, groupTurns } from '../shared/turns';
import { toolBreakdown, stepToolOccupied, type ToolRecord } from '../shared/tools';
import { failureSummary, type ExecutionEvent, type RetryRecord } from '../shared/retries';
import { reconcileCost } from '../shared/cost';
import {
  fail, ok, type Coverage, type Envelope, type FailureSummary, type GroupBreakdown,
  type HistoryCoverage, type JobDTO, type LatestStepDTO, type Page, type Scope,
  type FailureEventDTO, type SessionListItem, type SettingsDTO, type StatusDTO, type SummaryDTO,
  type ToolBreakdown, type TreeRowDTO
} from '../shared/contracts';
import type { Store, SessionSnapshot, ToolRow } from './store';
import type { SourceState } from './source';
import type { LiveCapture } from './live';
import type { Backfill } from './backfill';

export type ApiContext = {
  store: Store;
  source: SourceState;
  live: LiveCapture;
  backfill: Backfill;
  localReady: boolean;
  localBindMs: number | null;
  storageReadyMs: number | null;
  captureState: string;
  /** Confirmed clear reruns the shared resolution routine (no direct completion shortcut). */
  rerunResolution?: () => void;
};

const DEFAULT_SETTINGS: SettingsDTO = { retentionDays: 90, includeArchived: false, backfillLimit: 50 };
const clamp = (value: number | null, fallback: number, max: number): number =>
  value === null || !Number.isFinite(value) || value < 1 ? fallback : Math.min(Math.floor(value), max);
const scopeOf = (search: URLSearchParams): Scope => search.get('scope') === 'tree' ? 'tree' : 'own';
const outcomeOf = (step: { outcome?: import('../shared/contracts').StepOutcome; errorType: string | null; timing: { firstToken: number | null } }): import('../shared/contracts').StepOutcome =>
  step.outcome ?? (step.errorType !== null ? 'failed' : step.timing.firstToken !== null ? 'completed' : 'timing_unavailable');

/** Single mapper shared by POST /backfill, GET /jobs, status and summary. */
const jobDto = (row: any): import('../shared/contracts').JobDTO | null => row ? ({
  jobId: row.job_id, sessionId: row.session_id, scope: row.scope, mode: row.mode,
  trigger: row.trigger ?? 'manual', state: row.state,
  currentSession: row.current_session ?? null,
  pagesCommitted: Number(row.pages_committed ?? 0),
  sessionsTotal: Number(row.sessions_total ?? 0),
  sessionsCompleted: Number(row.sessions_completed ?? 0),
  errorClass: row.error_class ?? null,
  startedAt: Number(row.started_at ?? 0), finishedAt: row.finished_at ?? null,
  updatedAt: Number(row.updated_at ?? 0)
}) : null;

function cursorBinding(ctx: ApiContext, kind: 'sessions' | 'steps' | 'tree' | 'breakdowns', scope: Scope) {
  return {
    sourceId: ctx.source.sourceId,
    kind,
    scope,
    revision: String(ctx.store.aggregateVersion('global')),
    sourceGeneration: String(ctx.source.generationValue),
    settings: JSON.stringify(ctx.backfill.settings)
  };
}

const storeTools = (ctx: ApiContext, id: string): ToolRow[] =>
  typeof ctx.store.allTools === 'function' ? ctx.store.allTools(id) as ToolRow[] : [];
const storeBoundaries = (ctx: ApiContext, id: string) =>
  typeof ctx.store.userBoundaries === 'function' ? ctx.store.userBoundaries(id) : [];
const storeCompactions = (ctx: ApiContext, id: string) =>
  typeof ctx.store.compactionUsage === 'function' ? ctx.store.compactionUsage(id) : [];
const storeRetries = (ctx: ApiContext, id: string) =>
  typeof ctx.store.retries === 'function' ? ctx.store.retries(id) : [];
const storeExecutions = (ctx: ApiContext, id: string) =>
  typeof ctx.store.executionEvents === 'function' ? ctx.store.executionEvents(id) : [];

function sessionItem(snapshot: SessionSnapshot, isCurrent = false): SessionListItem {
  const unknown = snapshot.historyState === 'unknown';
  return {
    sessionId: snapshot.sessionId, parentId: snapshot.parentId ?? null, projectId: snapshot.projectId ?? null,
    activityAt: snapshot.activityAt ?? null,
    indexedSteps: unknown ? null : snapshot.indexedCount,
    historyComplete: unknown ? null : snapshot.historyState === 'complete',
    archived: unknown ? null : !!snapshot.archived,
    deleted: unknown ? null : !!snapshot.deleted,
    isCurrent
  };
}

/** Synthetic placeholder for a host-selected chat that has not been discovered yet. */
const currentPlaceholder = (sessionId: string): SessionSnapshot => ({
  sessionId, parentId: null, projectId: null, createdAt: null, activityAt: null,
  archived: 0, deleted: 0, historyState: 'unknown', indexedCount: 0,
  oldestIndexedAt: null, newestIndexedAt: null, liveCaptureStart: null,
  costUsd: null, input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null,
  observedAt: null
}) as unknown as SessionSnapshot;

function membersFor(ctx: ApiContext, sessionId: string, scope: Scope, includeArchived: boolean): string[] {
  if (scope === 'own') return [sessionId];
  const nodes = ctx.store.allSessions(includeArchived).map((s) => ({
    id: s.sessionId, parentId: s.parentId, archived: !!s.archived, deleted: !!s.deleted
  }));
  const tree = collectTree(sessionId, nodes, includeArchived);
  return tree.order.includes(sessionId) ? tree.order : [sessionId, ...tree.order];
}

/** Reuses snapshots already loaded by the calling route instead of re-reading them. */
function historyCoverage(ctx: ApiContext, snapshots: SessionSnapshot[]): HistoryCoverage {
  const hasFull = snapshots.some((s) => !!ctx.store.getChain(s.sessionId, 'messages:full'));
  const hasRecent = snapshots.some((s) => !!ctx.store.getChain(s.sessionId, 'messages:recent'));
  const completeSessions = snapshots.filter((s) => s.historyState === 'complete').length;
  return {
    mode: hasFull ? 'full' : (hasRecent ? 'recent' : null),
    archivedIncluded: ctx.backfill.settings.includeArchived,
    discoveredSessions: snapshots.length,
    completeSessions,
    indexedSessions: snapshots.filter((s) => s.indexedCount > 0).length,
    complete: snapshots.length > 0 && completeSessions === snapshots.length
  };
}

// Per-route collection helpers: each route loads only what its DTO needs.
const loadSteps = (ctx: ApiContext, members: string[]) =>
  members.flatMap((id) => ctx.store.allSteps(id))
    .sort((a, b) => (b.timing.created ?? 0) - (a.timing.created ?? 0) || a.messageId.localeCompare(b.messageId));
const loadSnapshots = (ctx: ApiContext, members: string[]) =>
  members.map((id) => ctx.store.sessionSnapshot(id)).filter((s): s is SessionSnapshot => !!s);
const loadTools = (ctx: ApiContext, members: string[]): Array<ToolRow & { sessionId: string }> =>
  members.flatMap((id) => storeTools(ctx, id).map((tool) => ({ ...tool, sessionId: id })));
const loadBoundaries = (ctx: ApiContext, members: string[]) =>
  members.flatMap((id) => storeBoundaries(ctx, id).map((b) => ({ ...b, sessionId: id })));
const loadRetries = (ctx: ApiContext, members: string[]): RetryRecord[] =>
  members.flatMap((id) => storeRetries(ctx, id));
const loadExecutions = (ctx: ApiContext, members: string[]): ExecutionEvent[] =>
  members.flatMap((id) => storeExecutions(ctx, id));
const loadCompactions = (ctx: ApiContext, members: string[]) =>
  members.flatMap((id) => storeCompactions(ctx, id));

function coverageFlags(coverage: HistoryCoverage, snapshots: SessionSnapshot[]) {
  const historyComplete = coverage.complete && snapshots.length > 0 && snapshots.every((s) => s.historyState === 'complete');
  const completeSessions = new Set(snapshots.filter((s) => s.historyState === 'complete').map((s) => s.sessionId));
  return { historyComplete, completeSessions };
}

const modelOfStep = (step: { providerId: string | null; modelId: string | null; modelVariant?: string | null } | undefined): string | null =>
  step?.providerId && step.modelId ? `${step.providerId}/${step.modelId}${step.modelVariant ? `#${step.modelVariant}` : ''}` : null;

function agentModelMaps(allSteps: ReturnType<typeof loadSteps>) {
  const agentBySession = new Map<string, string>();
  const modelBySession = new Map<string, string>();
  for (const step of allSteps) {
    if (step.agent && !agentBySession.has(step.sessionId)) agentBySession.set(step.sessionId, step.agent);
    const model = modelOfStep(step);
    if (model && !modelBySession.has(step.sessionId)) modelBySession.set(step.sessionId, model);
  }
  return { agentBySession, modelBySession };
}

function depthOf(id: string, nodes: Array<{ id: string; parentId: string | null }>): number {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  let depth = 0;
  let current = id;
  const seen = new Set<string>([id]);
  while (depth < 64) {
    const parent = byId.get(current)?.parentId;
    if (!parent || seen.has(parent)) break;
    seen.add(parent);
    current = parent;
    depth += 1;
  }
  return depth;
}

function treeIndexed(nodes: Array<{ id: string; parentId: string | null }>, indexed: Map<string, number>, order: string[]): Map<string, number> {
  const children = new Map<string, string[]>();
  for (const node of nodes) {
    if (!node.parentId) continue;
    const list = children.get(node.parentId) ?? [];
    list.push(node.id);
    children.set(node.parentId, list);
  }
  const result = new Map<string, number>();
  for (const id of order) {
    const stack = [id];
    let total = 0;
    const seen = new Set<string>();
    while (stack.length) {
      const current = stack.pop()!;
      if (seen.has(current)) continue;
      seen.add(current);
      total += indexed.get(current) ?? 0;
      for (const child of children.get(current) ?? []) stack.push(child);
    }
    result.set(id, total);
  }
  return result;
}

/** /steps: steps + boundaries/turns only; never loads tools, retries or executions. */
function stepsRoute(ctx: ApiContext, scope: Scope, members: string[], search: URLSearchParams): Envelope<unknown> {
  const limit = clamp(Number(search.get('limit')), 20, 50);
  const binding = cursorBinding(ctx, 'steps', scope);
  const before = decodeCursor(search.get('cursor'), binding);
  const allSteps = loadSteps(ctx, members);
  const index = before ? allSteps.findIndex((s) => s.messageId === before) : -1;
  const start = before ? (index >= 0 ? index + 1 : 0) : 0;
  const slice = allSteps.slice(start, start + limit);
  if (slice.length === 0) return ok({ items: [], nextCursor: null, overflowCount: 0 } as Page<import('../shared/contracts').StepRowDTO>);
  const boundaryRows = loadBoundaries(ctx, members);
  const snapshots = loadSnapshots(ctx, members);
  const { historyComplete, completeSessions } = coverageFlags(historyCoverage(ctx, snapshots), snapshots);
  const turns = groupTurns(boundaryRows,
    allSteps.map((s) => ({ sessionId: s.sessionId, createdAt: s.timing.created, completedAt: s.timing.completed }))
      .filter((v): v is { sessionId: string; createdAt: number; completedAt: number | null } => v.createdAt !== null),
    historyComplete, completeSessions);
  const items = slice.map((s) => {
    const tokens = stepTokens(s.tokens);
    const rates = stepRates(s.tokens, s.timing);
    const known = Object.values(s.tokens).filter((v) => v !== null).length;
    return {
      sessionId: s.sessionId, messageId: s.messageId, createdAt: s.timing.created,
      turnId: assignTurn(s.sessionId, s.timing.created, turns),
      agent: s.agent, model: modelOfStep(s),
      ttftMs: rates.ttftMs, generatedTps: rates.generatedTps, visibleTps: rates.visibleTps,
      streamMs: rates.streamMs, afterStreamMs: rates.afterStreamMs,
      promptTokens: tokens.promptTokens, generatedTokens: tokens.generatedTokens,
      inputTokens: s.tokens.input, outputTokens: s.tokens.output, reasoningTokens: s.tokens.reasoning,
      cacheReadTokens: s.tokens.cacheRead, cacheWriteTokens: s.tokens.cacheWrite,
      cacheHitRate: tokens.cacheHitRate,
      costUsd: s.costUsd, costSource: s.costSource, costKind: s.costKind,
      dataQualityCount: rates.dataQualityCount,
      status: outcomeOf(s), outcome: outcomeOf(s), eventStatus: s.eventStatus ?? null,
      partial: s.outcome === 'timing_unavailable' || s.timing.firstToken === null,
      coverage: { known, total: 5, complete: known === 5 } as Coverage
    };
  });
  return ok({
    items,
    nextCursor: allSteps.length > start + limit ? encodeCursor({ ...binding, cursor: slice[slice.length - 1].messageId }) : null,
    overflowCount: Math.max(0, allSteps.length - start - items.length)
  } as Page<import('../shared/contracts').StepRowDTO>);
}

/** /tree: tree state only; never loads boundaries, turns, retries or compactions. */
function treeRoute(ctx: ApiContext, sessionId: string, includeArchived: boolean, members: string[], search: URLSearchParams): Envelope<unknown> {
  const limit = clamp(Number(search.get('limit')), 100, 200);
  const binding = cursorBinding(ctx, 'tree', 'tree');
  const before = decodeCursor(search.get('cursor'), binding);
  const nodes = ctx.store.allSessions(includeArchived).map((s) => ({
    id: s.sessionId, parentId: s.parentId, archived: !!s.archived, deleted: !!s.deleted
  }));
  const tree = collectTree(sessionId, nodes, includeArchived);
  const indexed = new Map(nodes.map((n) => [n.id, ctx.store.sessionSnapshot(n.id)?.indexedCount ?? 0]));
  const totals = treeIndexed(nodes, indexed, tree.order);
  const index = before ? tree.order.indexOf(before) : -1;
  const start = before ? (index >= 0 ? index + 1 : 0) : 0;
  const pageIds = tree.order.slice(start, start + limit);
  if (pageIds.length === 0) return ok({ items: [], nextCursor: null, overflowCount: Math.max(0, tree.order.length - start) } as Page<TreeRowDTO>);
  const allSteps = loadSteps(ctx, members);
  const executionRows = loadExecutions(ctx, members);
  const toolRows = loadTools(ctx, members);
  const { agentBySession } = agentModelMaps(allSteps);

  // Tree state reflects the newest execution/step/tool event for a session.
  const stateEvents = new Map<string, Array<{ at: number; order: number; state: TreeRowDTO['state'] }>>();
  let stateOrder = 0;
  const pushStateEvent = (sid: string, at: number | null, state: TreeRowDTO['state']): void => {
    if (!sid || at === null || !Number.isFinite(at)) return;
    const list = stateEvents.get(sid) ?? [];
    list.push({ at, order: stateOrder++, state });
    stateEvents.set(sid, list);
  };
  for (const event of executionRows) {
    let state: TreeRowDTO['state'] | null = null;
    if (event.kind.includes('interrupted')) state = 'interrupted';
    else if (event.kind.includes('failed')) state = 'failed';
    else if (event.kind.includes('started') || event.kind.includes('running')) state = 'active';
    else if (['succeeded', 'completed', 'finished'].some((k) => event.kind.includes(k))) state = 'idle';
    if (state) pushStateEvent(event.sessionId, event.at, state);
  }
  for (const step of allSteps) {
    const outcome = outcomeOf(step);
    const state: TreeRowDTO['state'] = outcome === 'interrupted' ? 'interrupted'
      : outcome === 'failed' ? 'failed' : 'idle';
    pushStateEvent(step.sessionId, step.timing.completed ?? step.timing.created ?? step.eventAt ?? null, state);
  }
  for (const tool of toolRows) {
    pushStateEvent(tool.sessionId, tool.completedAt ?? tool.ranAt ?? tool.createdAt,
      tool.status === 'error' || tool.errorType !== null ? 'failed' : 'idle');
  }
  const latestState = new Map<string, TreeRowDTO['state']>();
  for (const [sid, events] of stateEvents) {
    events.sort((a, b) => a.at - b.at || a.order - b.order);
    latestState.set(sid, events[events.length - 1].state);
  }
  const stateOf = (sid: string): TreeRowDTO['state'] => latestState.get(sid) ?? 'idle';
  const interruptedBySession = new Map<string, number>();
  for (const step of allSteps) {
    if (step.outcome === 'interrupted') interruptedBySession.set(step.sessionId, (interruptedBySession.get(step.sessionId) ?? 0) + 1);
  }
  const rows: TreeRowDTO[] = pageIds.map((sid) => {
    const snapshot = ctx.store.sessionSnapshot(sid);
    const node = nodes.find((n) => n.id === sid)!;
    const memberOutcomes = allSteps.filter((step) => step.sessionId === sid).map(outcomeOf);
    const status: import('../shared/contracts').StepOutcome = memberOutcomes.includes('interrupted') ? 'interrupted'
      : memberOutcomes.includes('failed') ? 'failed'
        : memberOutcomes.includes('timing_unavailable') ? 'timing_unavailable' : 'completed';
    return {
      sessionId: sid, parentId: node.parentId, depth: depthOf(sid, nodes),
      marker: sid === tree.rootId ? tree.marker : 'none',
      archived: !!snapshot?.archived, deleted: !!snapshot?.deleted,
      indexedSteps: indexed.get(sid) ?? 0, treeIndexedSteps: totals.get(sid) ?? 0,
      historyComplete: snapshot?.historyState === 'complete',
      interruptedSteps: interruptedBySession.get(sid) ?? 0, status,
      agent: agentBySession.get(sid) ?? null, state: stateOf(sid)
    };
  });
  return ok({
    items: rows,
    nextCursor: tree.order.length > start + limit ? encodeCursor({ ...binding, cursor: tree.order[start + limit - 1] }) : null,
    overflowCount: Math.max(0, tree.order.length - start - rows.length)
  } as Page<TreeRowDTO>);
}

/** /breakdowns: loads only the collections required by the selected kind. */
function breakdownRoute(ctx: ApiContext, scope: Scope, members: string[], search: URLSearchParams): Envelope<unknown> {
  const limit = clamp(Number(search.get('limit')), 20, 50);
  const kind = search.get('kind') ?? 'agents';
  const requestedSort = search.get('sort') ?? '';
  const sortable = kind === 'agents' || kind === 'models';
  const sort = sortable && ['cost', 'tokens', 'steps', 'latency'].includes(requestedSort) ? requestedSort : 'cost';
  const baseBinding = cursorBinding(ctx, 'breakdowns', scope);
  const binding = { ...baseBinding, filter: kind, sort: sortable ? sort : '' };
  const allSteps = loadSteps(ctx, members);
  const snapshots = loadSnapshots(ctx, members);
  const { historyComplete } = coverageFlags(historyCoverage(ctx, snapshots), snapshots);
  let items: unknown[];
  if (kind === 'tools') {
    items = toolBreakdown(loadTools(ctx, members)) as ToolBreakdown[];
  } else if (kind === 'failures') {
    const toolRows = loadTools(ctx, members);
    const retryRows = loadRetries(ctx, members);
    const executionRows = loadExecutions(ctx, members);
    const failedSteps = allSteps.filter((s) => s.errorType !== null && outcomeOf(s) !== 'interrupted').length;
    const failedTools = toolRows.filter((t) => t.status === 'error' || t.errorType !== null).length;
    const completedSteps = allSteps.filter((s) => s.outcome === 'completed'
      || (s.outcome === undefined && s.errorType === null && s.timing.firstToken !== null)).length;
    items = [failureSummary(retryRows, executionRows, failedSteps, failedTools,
      { known: allSteps.length, total: allSteps.length, complete: historyComplete }, false, completedSteps,
      allSteps.filter((s) => outcomeOf(s) === 'interrupted').length) as FailureSummary];
  } else {
    const groups = new Map<string, typeof allSteps>();
    for (const step of allSteps) {
      const key = kind === 'models'
        ? `${step.providerId ?? 'Unknown'}/${step.modelId ?? 'Unknown'}${step.modelVariant ? `#${step.modelVariant}` : ''}`
        : (step.agent ?? 'Unknown');
      const list = groups.get(key) ?? [];
      list.push(step);
      groups.set(key, list);
    }
    const totalCost = allSteps.reduce((sum, s) => sum + (s.costUsd ?? 0), 0);
    items = [...groups.entries()].map(([label, rows]) => {
      const agg = aggregateSteps(rows);
      const knownCostRows = rows.filter((s) => s.costUsd !== null);
      const cost = knownCostRows.reduce((sum, s) => sum + s.costUsd!, 0);
      const costKnownInGroup = knownCostRows.length;
      return {
        id: label, label, steps: rows.length,
        generatedTokens: agg.generatedTokens.value, totalTokens: agg.totalTokens.value,
        recordedCostUsd: costKnownInGroup > 0 ? cost : null,
        avgTtftMs: agg.avgTtftMs.value, generatedTps: agg.generatedTps.value,
        share: totalCost > 0 ? cost / totalCost : null,
        coverage: {
          metric: { known: agg.generatedTokens.coverage.known, total: rows.length, complete: agg.generatedTokens.coverage.complete && historyComplete },
          cost: { known: costKnownInGroup, total: rows.length, complete: costKnownInGroup === rows.length && historyComplete }
        },
        partial: !historyComplete
          || !agg.generatedTokens.coverage.complete || !agg.totalTokens.coverage.complete
          || !agg.avgTtftMs.coverage.complete || !agg.generatedTps.coverage.complete
          || costKnownInGroup < rows.length
      } as GroupBreakdown;
    });
    const sortValue = (group: GroupBreakdown): number => {
      if (sort === 'cost') return group.recordedCostUsd ?? -1;
      if (sort === 'tokens') return group.totalTokens ?? -1;
      if (sort === 'steps') return group.steps;
      return group.avgTtftMs ?? -1;
    };
    items.sort((a, b) => sortValue(b as GroupBreakdown) - sortValue(a as GroupBreakdown)
      || (a as GroupBreakdown).label.localeCompare((b as GroupBreakdown).label));
  }
  const before = decodeCursor(search.get('cursor'), binding);
  const index = before ? items.findIndex((item: any) => item.id ?? item.label ?? item.name === before) : -1;
  const start = before ? (index >= 0 ? index + 1 : 0) : 0;
  const slice = items.slice(start, start + limit);
  const idOf = (item: any) => String(item.id ?? item.label ?? item.name ?? '');
  return ok({
    items: slice,
    nextCursor: items.length > start + limit ? encodeCursor({ ...binding, cursor: idOf(slice[slice.length - 1]) }) : null,
    overflowCount: Math.max(0, items.length - start - slice.length)
  } as Page<unknown>);
}

/** Summary: full DTO, but never builds boundaries/turns or tree-state. */
function summaryRoute(ctx: ApiContext, sessionId: string, scope: Scope, members: string[], search: URLSearchParams): Envelope<unknown> {
  const allSteps = loadSteps(ctx, members);
  const snapshots = loadSnapshots(ctx, members);
  const toolRows = loadTools(ctx, members);
  const retryRows = loadRetries(ctx, members);
  const executionRows = loadExecutions(ctx, members);
  const compactions = loadCompactions(ctx, members);
  const agg = aggregateSteps(allSteps);
  const coverage = historyCoverage(ctx, snapshots);
  const complete = coverage.complete && snapshots.length > 0 && snapshots.every((s) => s.historyState === 'complete');

  // One counting loop replaces separate cost/completed/failed/interrupted filter
  // passes. Predicates are identical to the previous filters.
  let assistantKnownCount = 0;
  let assistantCostSum = 0;
  let completedCount = 0;
  let interruptedCount = 0;
  const failedStepRows: typeof allSteps = [];
  for (const s of allSteps) {
    if (s.costUsd !== null) { assistantKnownCount += 1; assistantCostSum += s.costUsd; }
    if (s.outcome === 'completed'
      || (s.outcome === undefined && s.errorType === null && s.timing.firstToken !== null)) completedCount += 1;
    const outcome = outcomeOf(s);
    if (s.errorType !== null && outcome !== 'interrupted') failedStepRows.push(s);
    if (outcome === 'interrupted') interruptedCount += 1;
  }
  const assistantCost = assistantKnownCount > 0 ? assistantCostSum : null;

  const failedExecutions = executionRows.filter((e) => e.kind.includes('failed') || e.kind.includes('interrupted'));
  const failedTools = toolRows.filter((t) => t.status === 'error' || t.errorType !== null);
  const hasFailureSource = retryRows.length > 0 || failedExecutions.length > 0
    || failedTools.length > 0 || failedStepRows.length > 0;

  // Structured failure rows only: never command text, paths, transcript or raw error bodies.
  // With no failure source, return [] without building maps or sorting.
  let failureEvents: FailureEventDTO[] = [];
  if (hasFailureSource) {
    // stepByMessage is only needed to enrich retry rows; agent/model maps are
    // only needed to enrich execution/tool rows.
    const stepByMessage = retryRows.length > 0 ? new Map(allSteps.map((s) => [s.messageId, s])) : null;
    const maps = failedExecutions.length > 0 || failedTools.length > 0 ? agentModelMaps(allSteps) : null;
    failureEvents = [
      ...retryRows.map((r) => ({
        at: r.scheduledAt, kind: 'retry' as const, sessionId: r.sessionId,
        agent: stepByMessage?.get(r.messageId ?? '')?.agent ?? null,
        model: modelOfStep(r.messageId ? stepByMessage?.get(r.messageId) : undefined),
        attempt: r.attempt, errorType: r.errorType, errorStatus: r.errorStatus
      })),
      ...failedExecutions.map((e) => ({
        at: e.at, kind: (e.kind.includes('interrupted') ? 'execution_interrupted' : 'execution_failed') as FailureEventDTO['kind'],
        sessionId: e.sessionId, agent: maps?.agentBySession.get(e.sessionId) ?? null,
        model: maps?.modelBySession.get(e.sessionId) ?? null,
        attempt: null, errorType: e.errorType, errorStatus: e.errorStatus
      })),
      ...failedStepRows.map((s) => ({
        at: s.timing.created ?? s.eventAt ?? null, kind: 'step_failed' as const, sessionId: s.sessionId,
        agent: s.agent, model: modelOfStep(s), attempt: null, errorType: s.errorType, errorStatus: s.errorStatus
      })),
      ...failedTools.map((t) => ({
        at: t.ranAt ?? t.createdAt ?? null, kind: 'tool_failed' as const, sessionId: t.sessionId,
        agent: maps?.agentBySession.get(t.sessionId) ?? null,
        model: maps?.modelBySession.get(t.sessionId) ?? null,
        attempt: null, errorType: t.errorType ?? null, errorStatus: t.errorStatus ?? null
      }))
    ].sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || a.kind.localeCompare(b.kind)).slice(0, 50);
  }

  const cumulativeKnown = snapshots.length > 0 && snapshots.every((s) =>
    [s.input, s.output, s.reasoning, s.cacheRead, s.cacheWrite].every((v) => v !== null));
  const cumulativeComplete = cumulativeKnown && complete;
  const totalTokens = cumulativeKnown
    ? measure(snapshots.reduce((sum, s) => sum + (s.input ?? 0) + (s.cacheRead ?? 0) + (s.cacheWrite ?? 0) + (s.output ?? 0) + (s.reasoning ?? 0), 0),
      snapshots.length, snapshots.length, cumulativeComplete)
    : agg.totalTokens;

  const compactionKnownRows = compactions.filter((c) => c.costUsd !== null);
  const compactionCost = compactionKnownRows.length ? compactionKnownRows.reduce((sum, c) => sum + c.costUsd!, 0) : null;
  const sessionCosts = snapshots.map((s) => s.costUsd).filter((v): v is number => v !== null);
  const sessionCost = sessionCosts.length ? sessionCosts.reduce((a, b) => a + b, 0) : null;
  const reconciliation = reconcileCost({
    assistantCostUsd: assistantCost,
    assistantRecords: { known: assistantKnownCount, total: allSteps.length },
    compactionCostUsd: compactionCost,
    compactionRecords: { known: compactionKnownRows.length, total: compactions.length },
    sessionCostUsd: sessionCost,
    historyComplete: complete,
    sessionSnapshots: snapshots.length,
    knownSessionSnapshots: sessionCosts.length,
    cumulativeObservedAt: snapshots[0]?.observedAt ?? null,
    sessionLabel: scope === 'tree' ? 'Sum of session recorded totals' : 'Session recorded total'
  });
  const assistantKnown = assistantCost !== null;
  const compactionKnown = compactionCost !== null;
  const indexedFallback = assistantKnown || compactionKnown
    ? (assistantCost ?? 0) + (compactionCost ?? 0) : null;
  const costKnownAll = snapshots.length > 0 && sessionCosts.length === snapshots.length;
  const sessionRecordedCost = sessionCost !== null
    ? measure(sessionCost, sessionCosts.length, snapshots.length, costKnownAll && complete)
    : measure(indexedFallback,
      assistantKnownCount + compactionKnownRows.length,
      allSteps.length + compactions.length, false);
  const costLabel = sessionCost !== null
    ? (scope === 'tree' ? 'Sum of session recorded totals' as const : 'Session recorded total' as const)
    : (assistantKnown || compactionKnown ? 'Indexed recorded cost' as const : 'Recorded cost unavailable' as const);

  let toolOccupiedMs: ReturnType<typeof measure>;
  let otherAfterStreamMs: ReturnType<typeof measure>;
  if (toolRows.length === 0) {
    // No tools: no per-step occupancy objects or grouping map are needed. With
    // an empty tool set every step's total union is 0 and fully available; the
    // residual is available exactly when streamed/completed form a valid span.
    let residualSum = 0;
    let afterKnown = 0;
    for (const step of allSteps) {
      const streamed = step.timing.streamed;
      const completed = step.timing.completed;
      if (streamed !== null && completed !== null && completed >= streamed) {
        afterKnown += 1;
        residualSum += completed - streamed;
      }
    }
    toolOccupiedMs = measure(allSteps.length > 0 ? 0 : null,
      allSteps.length, allSteps.length, complete && allSteps.length === allSteps.length);
    otherAfterStreamMs = measure(afterKnown > 0 ? residualSum : null,
      afterKnown, allSteps.length, complete);
  } else {
    const toolsByMessage = new Map<string, ToolRecord[]>();
    for (const tool of toolRows) {
      const key = tool.messageId ?? '';
      const list = toolsByMessage.get(key) ?? [];
      list.push(tool);
      toolsByMessage.set(key, list);
    }
    const occupancy = allSteps.map((step) => stepToolOccupied(toolsByMessage.get(step.messageId) ?? [], step.timing.streamed, step.timing.completed));
    const occupiedKnown = occupancy.filter((o) => o.totalAvailable).length;
    toolOccupiedMs = measure(
      allSteps.length > 0 ? occupancy.reduce((sum, o) => sum + o.totalUnionMs, 0) : null,
      occupiedKnown, allSteps.length, complete && occupiedKnown === allSteps.length
    );
    const afterKnown = occupancy.filter((o) => o.residualAvailable && o.otherAfterStreamMs !== null).length;
    otherAfterStreamMs = measure(afterKnown ? occupancy.reduce((sum, o) => sum + (o.otherAfterStreamMs ?? 0), 0) : null, afterKnown, allSteps.length, complete);
  }

  const failures = failureSummary(retryRows, executionRows, failedStepRows.length, failedTools.length,
    { known: allSteps.length, total: allSteps.length, complete }, false, completedCount, interruptedCount);

  const latestSteps: LatestStepDTO[] = allSteps.slice(0, 5).map((s) => {
    const tokens = stepTokens(s.tokens);
    const rates = stepRates(s.tokens, s.timing);
    const known = Object.values(s.tokens).filter((v) => v !== null).length;
    return {
      messageId: s.messageId, createdAt: s.timing.created, agent: s.agent, model: modelOfStep(s),
      ttftMs: rates.ttftMs, generatedTps: rates.generatedTps,
      streamMs: rates.streamMs, afterStreamMs: rates.afterStreamMs,
      costUsd: s.costUsd, costSource: s.costSource, costKind: s.costKind,
      status: outcomeOf(s), outcome: outcomeOf(s),
      eventStatus: s.eventStatus ?? null,
      partial: s.outcome === 'timing_unavailable' || s.timing.firstToken === null,
      promptTokens: tokens.promptTokens, generatedTokens: tokens.generatedTokens,
      cacheHitRate: tokens.cacheHitRate, dataQualityCount: rates.dataQualityCount,
      coverage: { known, total: 5, complete: known === 5 }
    } as LatestStepDTO;
  });

  return ok({
    sessionId, scope, scopeSessionIds: members, historyCoverage: coverage,
    aggregateVersion: ctx.store.aggregateVersion('global'),
    captureState: ctx.captureState, localReady: ctx.localReady,
    sourceGeneration: ctx.source.generationValue, sourceChanged: ctx.source.changed,
    totalTokens,
    tokenComposition: {
      input: agg.inputTokens, output: agg.outputTokens, reasoning: agg.reasoningTokens,
      cacheRead: agg.cacheReadTokens, cacheWrite: agg.cacheWriteTokens, cacheHitRate: agg.cacheHitRate
    },
    sessionRecordedCost, costLabel,
    costSource: sessionCost !== null ? 'session_cumulative' : (assistantKnown || compactionKnown ? 'indexed_recorded' : null),
    costKind: sessionCost !== null || assistantKnown || compactionKnown ? 'reported_or_estimated' : null,
    observedAt: snapshots[0]?.observedAt ?? null,
    avgTtftMs: agg.avgTtftMs, generatedTps: agg.generatedTps,
    streamMs: agg.streamMs, afterStreamMs: agg.afterStreamMs,
    toolOccupiedMs, otherAfterStreamMs, dataQualityCount: agg.dataQualityCount,
    reconciliation, failures, failureEvents,
    latestSteps, indexedSteps: allSteps.length, historyComplete: complete,
    // findJobForSession already returns a normalized camelCase JobDTO; mapping
    // it through jobDto (a raw-row mapper) would blank every field.
    backfillJob: typeof ctx.backfill.findJobForSession === 'function'
      ? ctx.backfill.findJobForSession(sessionId, scope) : null
  } as SummaryDTO);
}

export function handleApi(method: string, pathname: string, search: URLSearchParams, ctx: ApiContext, body?: unknown): Envelope<unknown> {
  if (pathname === '/v1/status') {
    return ok({
      localReady: ctx.localReady, captureState: ctx.captureState,
      localBindMs: ctx.localBindMs, storageReadyMs: ctx.storageReadyMs,
      sourceGeneration: ctx.source.generationValue, sourceChanged: ctx.source.changed,
      queueDepth: ctx.live.queueDepth, lastEventAt: ctx.live.lastEventAt,
      lastResyncAt: ctx.live.lastResyncAt,
      eventGapCount: ctx.live.eventGapCount ?? 0,
      resyncSessions: typeof ctx.live.resyncSessions !== 'undefined' ? ctx.live.resyncSessions : [],
      watchLeases: typeof ctx.live.watchedSessions !== 'undefined' ? ctx.live.watchedSessions : [],
      captureMode: ctx.live.captureMode ?? 'live',
      permissionRequired: !!(ctx.live as any).permissionRequired,
      streamReady: !!(ctx.live as any).streamReady,
      resyncComplete: !!(ctx.live as any).resyncComplete,
      currentSessionId: typeof ctx.store.getCurrentHostSession === 'function' ? ctx.store.getCurrentHostSession(ctx.source.sourceId) : null,
      ...(() => {
        const listed = typeof ctx.store.listJobs === 'function'
          ? ctx.store.listJobs(ctx.source.sourceId) : { items: [] as any[], total: 0 };
        return {
          backfillJobs: listed.items.map(jobDto).filter((job): job is import('../shared/contracts').JobDTO => !!job).slice(0, 10),
          backfillJobsOverflowCount: Math.max(0, listed.total - 10)
        };
      })(),
      capabilities: ['opencode']
    } as StatusDTO);
  }

  if (pathname === '/v1/sessions' && method === 'GET') {
    const limit = clamp(Number(search.get('limit')), 20, 100);
    const binding = cursorBinding(ctx, 'sessions', 'own');
    const before = decodeCursor(search.get('cursor'), binding);
    // One canonical ordered list: host-current chat first (real or synthetic),
    // then roots and locally known orphans excluding the current ID.
    const currentId = typeof ctx.store.getCurrentHostSession === 'function'
      ? ctx.store.getCurrentHostSession(ctx.source.sourceId) : null;
    const known = new Set(ctx.store.knownSessionIds());
    const rest = ctx.store.recentSessions(10000, ctx.backfill.settings.includeArchived)
      .filter((snapshot) => snapshot.sessionId !== currentId
        && (!snapshot.parentId || !known.has(snapshot.parentId)))
      .map((snapshot) => ({ snapshot, isCurrent: false }));
    const current = currentId
      ? [{ snapshot: ctx.store.sessionSnapshot(currentId) ?? currentPlaceholder(currentId), isCurrent: true }]
      : [];
    const all = [...current, ...rest];
    const index = before ? all.findIndex((entry) => entry.snapshot.sessionId === before) : -1;
    const start = before ? (index >= 0 ? index + 1 : 0) : 0;
    const rows = all.slice(start, start + limit);
    return ok({
      items: rows.map((entry) => sessionItem(entry.snapshot, entry.isCurrent)),
      nextCursor: rows.length === limit && start + limit < all.length
        ? encodeCursor({ ...binding, cursor: rows[rows.length - 1].snapshot.sessionId }) : null,
      overflowCount: Math.max(0, all.length - start - rows.length)
    } as Page<SessionListItem>);
  }

  if (pathname === '/v1/settings') {
    if (method === 'POST') {
      const input = (body ?? {}) as Partial<SettingsDTO>;
      const settings: SettingsDTO = {
        retentionDays: input.retentionDays === 'forever' || (typeof input.retentionDays === 'number' && input.retentionDays >= 1)
          ? input.retentionDays! : DEFAULT_SETTINGS.retentionDays,
        includeArchived: typeof input.includeArchived === 'boolean' ? input.includeArchived : DEFAULT_SETTINGS.includeArchived,
        backfillLimit: clamp(typeof input.backfillLimit === 'number' ? input.backfillLimit : null, 50, 100)
      };
      ctx.store.setSettings(settings);
      if (typeof ctx.store.applyRetention === 'function') ctx.store.applyRetention(settings.retentionDays);
      return ok(settings);
    }
    return ok(ctx.store.getSettings(DEFAULT_SETTINGS));
  }

  if (pathname === '/v1/data/clear' && method === 'POST') {
    if ((body as { confirmation?: string } | undefined)?.confirmation !== 'CLEAR_METRICS') {
      return fail('CONFIRMATION_REQUIRED', 'Type CLEAR_METRICS to confirm.', false);
    }
    // Retire runners and in-flight reads first, then bump the generation so any
    // late callback is discarded before it can repopulate the cleared database.
    const wasRunning = typeof ctx.live.isRunning === 'boolean' ? ctx.live.isRunning : false;
    if (typeof ctx.backfill.cancelAll === 'function') ctx.backfill.cancelAll();
    if (typeof ctx.live.stop === 'function') ctx.live.stop();
    if (typeof ctx.source.bump === 'function') ctx.source.bump();
    ctx.store.clearAllMetrics();
    if (typeof ctx.live.resetAfterClear === 'function') ctx.live.resetAfterClear();
    if (typeof ctx.store.checkpoint === 'function') ctx.store.checkpoint();
    if (wasRunning && typeof ctx.live.start === 'function') ctx.live.start();
    // No direct resync shortcut: rerun the shared generation-checked routine.
    if (typeof ctx.rerunResolution === 'function') ctx.rerunResolution();
    return ok({ cleared: true });
  }

  const jobMatch = /^\/v1\/jobs\/([^/]+)$/.exec(pathname);
  if (jobMatch) {
    const row = ctx.store.getJob(decodeURIComponent(jobMatch[1]));
    if (!row) return fail('NOT_FOUND', 'Unknown job.', false);
    return ok(jobDto(row) as JobDTO);
  }

  const match = /^\/v1\/session\/([^/]+)(?:\/(steps|tree|breakdowns|backfill|backfill\/cancel))?$/.exec(pathname);
  if (!match) return fail('NOT_FOUND', 'Unknown route.', false);
  const sessionId = decodeURIComponent(match[1]);
  const sub = match[2] ?? '';
  const scope = scopeOf(search);
  ctx.backfill.touch(sessionId);

  if (sub === 'backfill' && method === 'POST') {
    const input = (body ?? {}) as { scope?: unknown; mode?: unknown; trigger?: unknown };
    const requestScope = input.scope;
    const requestMode = input.mode;
    const trigger = input.trigger === undefined ? 'manual' : input.trigger;
    if (requestScope !== 'own' && requestScope !== 'tree'
      || requestMode !== 'recent' && requestMode !== 'full'
      || (trigger !== 'panel-open' && trigger !== 'manual')
      || (trigger === 'panel-open' && (requestScope !== 'own' || requestMode !== 'recent'))) {
      return fail('INVALID_REQUEST', 'Invalid scope, mode or trigger.', false);
    }
    if (trigger === 'panel-open') {
      if (typeof ctx.store.setCurrentHostSession === 'function'
        && ctx.store.setCurrentHostSession(sessionId, ctx.source.sourceId)) ctx.store.bumpAggregate('global');
    }
    const result = ctx.backfill.start(sessionId, requestScope, requestMode, trigger);
    return ok({ ...result, job: jobDto(ctx.store.getJob(result.jobId)) });
  }
  if (sub === 'backfill/cancel' && method === 'POST') {
    const bodyScope = (body as { scope?: string } | undefined)?.scope;
    const cancelScope: Scope = bodyScope === 'tree' || bodyScope === 'own' ? bodyScope : scope;
    return ok({ cancelled: ctx.backfill.cancel(sessionId, cancelScope) });
  }

  const includeArchived = ctx.backfill.settings.includeArchived;
  const members = membersFor(ctx, sessionId, scope, includeArchived);
  // Renew the lease for the selected session and every resolved tree member.
  if (typeof ctx.live.watch === 'function') for (const id of [sessionId, ...members]) ctx.live.watch(id);

  // Branch before loading any collection: each route touches only the data
  // needed for its DTO. Unrelated work (boundaries/turns, tree state, retries,
  // executions, tools, compactions) is never performed for other routes.
  if (sub === 'steps' && method === 'GET') return stepsRoute(ctx, scope, members, search);
  if (sub === 'tree' && method === 'GET') return treeRoute(ctx, sessionId, includeArchived, members, search);
  if (sub === 'breakdowns' && method === 'GET') return breakdownRoute(ctx, scope, members, search);
  if (sub !== '' || method !== 'GET') return fail('NOT_FOUND', 'Unknown route.', false);
  return summaryRoute(ctx, sessionId, scope, members, search);
}

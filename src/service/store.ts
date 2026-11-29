import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { migrate } from './migrate';
import { normalizeErrorClass } from './opencode';
import type { StepMetrics, TokenFields } from '../shared/contracts';

export type ToolRow = {
  messageId: string;
  toolId: string; name: string | null; createdAt: number | null; ranAt: number | null;
  completedAt: number | null; status: string | null; executed: number;
  errorType: string | null; errorStatus: number | null;
};

export type SessionSnapshot = {
  sessionId: string; parentId: string | null; projectId: string | null; createdAt: number | null;
  activityAt: number | null; archived: number; deleted: number; historyState: string;
  indexedCount: number; oldestIndexedAt: number | null; newestIndexedAt: number | null;
  costUsd: number | null; input: number | null; output: number | null; reasoning: number | null;
  cacheRead: number | null; cacheWrite: number | null; observedAt: number | null;
  metadataObservedAt?: number | null;
  liveCaptureStart?: number | null;
};

export function hashFields(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export type BackfillExtras = {
  users?: Array<{ id: string; createdAt: number | null }>;
  compactions?: Array<{ messageId: string; observedAt: number | null; tokens: TokenFields; cost: number | null }>;
  retries?: Array<{ recordId: string; eventId: string | null; messageId: string | null; attempt: number | null; scheduledAt: number | null; errorType: string | null; errorStatus: number | null }>;
};

export class GenerationMismatch extends Error {
  constructor() { super('source generation changed before commit'); }
}

type Prepared = ReturnType<DatabaseSync['prepare']>;

type CachedStatements = {
  metaGet: Prepared;
  metaSet: Prepared;
  stepHash: Prepared;
  stepUpsert: Prepared;
  toolUpsert: Prepared;
  sessionGet: Prepared;
  sessionUpsert: Prepared;
  stepsAll: Prepared;
  stepsLimited: Prepared;
  toolsForSession: Prepared;
  boundariesForSession: Prepared;
  compactionsForSession: Prepared;
  retriesForSession: Prepared;
  executionsForSession: Prepared;
  chainGet: Prepared;
  recentSessions: Prepared;
  recentSessionsWithArchived: Prepared;
  knownSessionIds: Prepared;
  sessionExists: Prepared;
  sessionActivity: Prepared;
  sessionByParent: Prepared;
  partialStep: Prepared;
  userInsert?: Prepared;
  compactionUpsert?: Prepared;
  retryInsert?: Prepared;
};

export class Store {
  readonly db: DatabaseSync;
  private cached?: CachedStatements;

  constructor(dataDir: string) {
    this.db = new DatabaseSync(join(dataDir, 'metrics.sqlite3'));
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;');
    migrate(this.db);
  }

  /** Fixed SQL is prepared once per Store; page-size-dependent SQL is not cached. */
  get preparedStatementCount(): number {
    return this.cached ? Object.values(this.cached).filter(Boolean).length : 0;
  }

  private statements(): CachedStatements {
    if (this.cached) return this.cached;
    this.cached = {
      metaGet: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
      metaSet: this.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
      stepHash: this.db.prepare('SELECT field_hash FROM steps WHERE source_id=? AND session_id=? AND message_id=?'),
      stepUpsert: this.db.prepare(`INSERT INTO steps (
        source_id, session_id, message_id, turn_id, created_at, first_token_at, streamed_at, completed_at,
        agent_id, provider_id, model_id, model_variant, input_tokens, output_tokens, reasoning_tokens,
        cache_read_tokens, cache_write_tokens, cost_usd, cost_source, cost_kind, finish, error_type,
        error_status, retry_attempt, retry_at, event_type, event_input_tokens, event_output_tokens,
        event_reasoning_tokens, event_cache_read_tokens, event_cache_write_tokens, event_cost_usd,
        event_status, outcome, persistence, event_at, field_hash
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_id, session_id, message_id) DO UPDATE SET
        turn_id=excluded.turn_id, created_at=excluded.created_at, first_token_at=excluded.first_token_at,
        streamed_at=excluded.streamed_at, completed_at=excluded.completed_at,
        agent_id=excluded.agent_id, provider_id=excluded.provider_id, model_id=excluded.model_id,
        model_variant=excluded.model_variant, input_tokens=excluded.input_tokens,
        output_tokens=excluded.output_tokens, reasoning_tokens=excluded.reasoning_tokens,
        cache_read_tokens=excluded.cache_read_tokens, cache_write_tokens=excluded.cache_write_tokens,
        cost_usd=excluded.cost_usd, cost_source=excluded.cost_source, cost_kind=excluded.cost_kind,
        finish=excluded.finish, error_type=excluded.error_type, error_status=excluded.error_status,
        retry_attempt=excluded.retry_attempt, retry_at=excluded.retry_at,
        event_type=excluded.event_type, event_input_tokens=excluded.event_input_tokens,
        event_output_tokens=excluded.event_output_tokens, event_reasoning_tokens=excluded.event_reasoning_tokens,
        event_cache_read_tokens=excluded.event_cache_read_tokens, event_cache_write_tokens=excluded.event_cache_write_tokens,
        event_cost_usd=excluded.event_cost_usd, event_status=excluded.event_status, outcome=excluded.outcome,
        persistence=excluded.persistence, event_at=excluded.event_at, field_hash=excluded.field_hash`),
      toolUpsert: this.db.prepare(`INSERT INTO tools (
        source_id, session_id, message_id, tool_id, name, created_at, ran_at, completed_at,
        status, executed, error_type, error_status, field_hash
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_id, session_id, message_id, tool_id) DO UPDATE SET
        name=excluded.name, created_at=excluded.created_at, ran_at=excluded.ran_at,
        completed_at=excluded.completed_at, status=excluded.status, executed=excluded.executed,
        error_type=excluded.error_type, error_status=excluded.error_status, field_hash=excluded.field_hash
      WHERE tools.field_hash <> excluded.field_hash`),
      sessionGet: this.db.prepare('SELECT * FROM sessions WHERE source_id=? AND session_id=?'),
      sessionUpsert: this.db.prepare(`INSERT INTO sessions (
        source_id, session_id, parent_id, project_id, created_at, activity_at, archived, deleted,
        history_state, indexed_count, oldest_indexed_at, newest_indexed_at, live_capture_start,
        cum_cost_usd, cum_cost_source, cum_cost_kind, cum_input, cum_output, cum_reasoning,
        cum_cache_read, cum_cache_write, cum_observed_at, metadata_observed_at, field_hash
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_id, session_id) DO UPDATE SET
        parent_id=excluded.parent_id, project_id=excluded.project_id,
        activity_at=excluded.activity_at, archived=excluded.archived, deleted=excluded.deleted,
        history_state=excluded.history_state, indexed_count=excluded.indexed_count,
        oldest_indexed_at=excluded.oldest_indexed_at, newest_indexed_at=excluded.newest_indexed_at,
        live_capture_start=excluded.live_capture_start,
        cum_cost_usd=excluded.cum_cost_usd, cum_cost_source=excluded.cum_cost_source,
        cum_cost_kind=excluded.cum_cost_kind, cum_input=excluded.cum_input,
        cum_output=excluded.cum_output, cum_reasoning=excluded.cum_reasoning,
        cum_cache_read=excluded.cum_cache_read, cum_cache_write=excluded.cum_cache_write,
        cum_observed_at=excluded.cum_observed_at, metadata_observed_at=excluded.metadata_observed_at,
        field_hash=excluded.field_hash`),
      stepsAll: this.db.prepare('SELECT * FROM steps WHERE session_id=? AND source_id=? ORDER BY created_at DESC'),
      stepsLimited: this.db.prepare('SELECT * FROM steps WHERE session_id=? AND source_id=? ORDER BY created_at DESC LIMIT ?'),
      toolsForSession: this.db.prepare('SELECT * FROM tools WHERE session_id=? AND source_id=?'),
      boundariesForSession: this.db.prepare('SELECT * FROM user_boundaries WHERE session_id=? AND source_id=? ORDER BY created_at'),
      compactionsForSession: this.db.prepare('SELECT * FROM compaction_usage WHERE session_id=? AND source_id=?'),
      retriesForSession: this.db.prepare('SELECT * FROM retry_events WHERE session_id=? AND source_id=?'),
      executionsForSession: this.db.prepare('SELECT * FROM execution_events WHERE session_id=? AND source_id=?'),
      chainGet: this.db.prepare('SELECT * FROM sync_state WHERE source_id=? AND session_id=? AND chain_id=?'),
      recentSessions: this.db.prepare('SELECT * FROM sessions WHERE source_id=? AND deleted=0 AND archived=0 ORDER BY activity_at DESC, session_id DESC LIMIT ?'),
      recentSessionsWithArchived: this.db.prepare('SELECT * FROM sessions WHERE source_id=? AND deleted=0 ORDER BY activity_at DESC, session_id DESC LIMIT ?'),
      knownSessionIds: this.db.prepare('SELECT session_id FROM sessions WHERE source_id=?'),
      sessionExists: this.db.prepare('SELECT 1 FROM sessions WHERE source_id=? AND session_id=?'),
      sessionActivity: this.db.prepare('SELECT activity_at FROM sessions WHERE source_id=? AND session_id=?'),
      sessionByParent: this.db.prepare('SELECT session_id FROM sessions WHERE source_id=? AND parent_id=?'),
      partialStep: this.db.prepare('SELECT persistence FROM steps WHERE source_id=? AND session_id=? AND message_id=?')
    };
    return this.cached;
  }

  getMeta(key: string): string | null {
    const row = this.statements().metaGet.get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.statements().metaSet.run(key, value);
  }

  /** Persisted identity nonce: each LiveCapture instance gets a unique value. */
  allocateLocalNonce(): number {
    const next = Number(this.getMeta('local_nonce') ?? '0') + 1;
    this.setMeta('local_nonce', String(next));
    return next;
  }

  bumpAggregate(scopeKey: string): number {
    const key = `aggregate:${scopeKey}`;
    const next = Number(this.getMeta(key) ?? '0') + 1;
    this.setMeta(key, String(next));
    return next;
  }

  aggregateVersion(scopeKey: string): number {
    return Number(this.getMeta(`aggregate:${scopeKey}`) ?? '0');
  }

  hasStep(sourceId: string, sessionId: string, messageId: string): boolean {
    return !!this.statements().stepHash.get(sourceId, sessionId, messageId);
  }

  /** A partial row may be upgraded by a later authoritative read; it is not complete. */
  isPartialStep(sourceId: string, sessionId: string, messageId: string): boolean {
    const row = this.statements().partialStep.get(sourceId, sessionId, messageId) as { persistence: string | null } | undefined;
    return !!row && row.persistence === 'partial';
  }

  upsertSession(sourceId: string, snapshot: SessionSnapshot, generation: number, expectedGeneration?: number): void {
    if (expectedGeneration !== undefined && expectedGeneration !== generation) throw new GenerationMismatch();
    const incomingHash = hashFields([
      snapshot.parentId, snapshot.projectId, snapshot.historyState, snapshot.indexedCount,
      snapshot.oldestIndexedAt, snapshot.newestIndexedAt, snapshot.observedAt, snapshot.costUsd,
      snapshot.input, snapshot.output, snapshot.reasoning, snapshot.cacheRead, snapshot.cacheWrite
    ]);
    const prior = this.statements().sessionGet.get(sourceId, snapshot.sessionId) as any;
    const before = prior ? hashFields([prior.field_hash, prior.archived, prior.deleted, prior.metadata_observed_at]) : '';
    const after = hashFields([incomingHash, snapshot.archived, snapshot.deleted, snapshot.metadataObservedAt ?? null]);
    if (prior && before === after) return;

    // Null-aware activity: null/null stays unknown, one null takes the known
    // value (including explicit 0), both take the maximum.
    const priorActivity = prior?.activity_at != null ? Number(prior.activity_at) : null;
    const incomingActivity = snapshot.activityAt;
    const activityAt = priorActivity === null ? incomingActivity
      : incomingActivity === null ? priorActivity : Math.max(priorActivity, incomingActivity);
    const deleted = prior ? Number(prior.deleted ?? 0) || snapshot.deleted : snapshot.deleted;
    const indexedCount = prior ? Math.max(Number(prior.indexed_count ?? 0), snapshot.indexedCount) : snapshot.indexedCount;
    const oldest = prior && prior.oldest_indexed_at != null
      ? Math.min(Number(prior.oldest_indexed_at), snapshot.oldestIndexedAt ?? Number(prior.oldest_indexed_at))
      : snapshot.oldestIndexedAt;
    const newest = prior && prior.newest_indexed_at != null
      ? Math.max(Number(prior.newest_indexed_at), snapshot.newestIndexedAt ?? Number(prior.newest_indexed_at))
      : snapshot.newestIndexedAt;
    // Cumulative group: only a non-null incoming observation may replace the
    // stored snapshot, and never with an older timestamp.
    const priorObserved = prior?.cum_observed_at != null ? Number(prior.cum_observed_at) : null;
    const incomingObserved = snapshot.observedAt;
    // An initial insert may carry a null observation; a conflicting row needs
    // a non-null incoming timestamp before any cumulative replacement.
    const useCumulative = !prior || (incomingObserved !== null
      && (priorObserved === null || incomingObserved >= priorObserved));
    // Metadata group: non-null, strictly newer timestamps replace; ties are
    // first-wins. parent/project/archive travel with this group.
    const priorMetaAt = prior?.metadata_observed_at != null ? Number(prior.metadata_observed_at) : null;
    const incomingMetaAt = snapshot.metadataObservedAt ?? null;
    const useMetadata = !prior || (incomingMetaAt !== null
      && (priorMetaAt === null || incomingMetaAt > priorMetaAt));
    const liveStart = prior && prior.live_capture_start != null ? Number(prior.live_capture_start) : snapshot.liveCaptureStart ?? null;

    // When the incoming metadata loses, bind the stored values verbatim —
    // including stored NULL — so stale/null data cannot overwrite a stored null.
    const boundParentId = prior ? (useMetadata ? snapshot.parentId ?? null : prior.parent_id ?? null) : (snapshot.parentId ?? null);
    const boundProjectId = prior ? (useMetadata ? snapshot.projectId ?? null : prior.project_id ?? null) : (snapshot.projectId ?? null);
    this.statements().sessionUpsert.run(
        sourceId, snapshot.sessionId,
        boundParentId, boundProjectId,
        snapshot.createdAt ?? prior?.created_at ?? null,
        activityAt, useMetadata ? snapshot.archived : (prior?.archived ?? snapshot.archived), deleted,
        snapshot.historyState, indexedCount, oldest, newest, liveStart,
        useCumulative ? snapshot.costUsd : (prior?.cum_cost_usd ?? null),
        useCumulative ? 'session_cumulative' : (prior?.cum_cost_source ?? null),
        useCumulative ? 'reported_or_estimated' : (prior?.cum_cost_kind ?? null),
        useCumulative ? snapshot.input : (prior?.cum_input ?? null),
        useCumulative ? snapshot.output : (prior?.cum_output ?? null),
        useCumulative ? snapshot.reasoning : (prior?.cum_reasoning ?? null),
        useCumulative ? snapshot.cacheRead : (prior?.cum_cache_read ?? null),
        useCumulative ? snapshot.cacheWrite : (prior?.cum_cache_write ?? null),
        useCumulative ? incomingObserved : priorObserved,
        useMetadata ? incomingMetaAt : priorMetaAt, after
      );
  }

  private writeStepAndTools(sourceId: string, step: StepMetrics, tools: ToolRow[]): void {
    const stmts = this.statements();
    // field_hash guard: an identical step is a no-op, including on duplicate pages.
    const prior = stmts.stepHash.get(sourceId, step.sessionId, step.messageId) as { field_hash: string } | undefined;
    if (!prior || prior.field_hash !== step.fieldHash) {
      stmts.stepUpsert.run(
        sourceId, step.sessionId, step.messageId, step.turnId, step.timing.created, step.timing.firstToken,
        step.timing.streamed, step.timing.completed, step.agent, step.providerId, step.modelId,
        step.modelVariant, step.tokens.input, step.tokens.output, step.tokens.reasoning,
        step.tokens.cacheRead, step.tokens.cacheWrite, step.costUsd, step.costSource, step.costKind,
        step.finish, step.errorType, step.errorStatus, step.retryAttempt ?? null, step.retryAt ?? null,
        step.eventType ?? null, step.eventTokens?.input ?? null, step.eventTokens?.output ?? null,
        step.eventTokens?.reasoning ?? null, step.eventTokens?.cacheRead ?? null, step.eventTokens?.cacheWrite ?? null,
        step.eventCostUsd ?? null, step.eventStatus ?? null, step.outcome ?? null,
        step.persistence ?? 'authoritative', step.eventAt ?? null, step.fieldHash
      );
    }
    // Tools are optional: prepare and run only when the page actually has tools.
    if (tools.length === 0) return;
    for (const tool of tools) {
      stmts.toolUpsert.run(sourceId, step.sessionId, step.messageId, tool.toolId, tool.name,
        tool.createdAt, tool.ranAt, tool.completedAt, tool.status, tool.executed,
        tool.errorType, tool.errorStatus, hashFields(tool));
    }
  }

  upsertStep(sourceId: string, step: StepMetrics, tools: ToolRow[], generation: number): boolean {
    const before = this.statements().stepHash.get(sourceId, step.sessionId, step.messageId) as { field_hash: string } | undefined;
    if (before && before.field_hash === step.fieldHash) return false;
    this.db.exec('BEGIN');
    try {
      this.writeStepAndTools(sourceId, step, tools);
      this.setMeta('source_generation', String(generation));
      this.db.exec('COMMIT');
      return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** One generation-checked transaction for step, tools, session metadata and aggregate invalidation. */
  commitFinalStep(
    sourceId: string,
    step: StepMetrics,
    tools: ToolRow[],
    sessionUpdate: SessionSnapshot | null,
    generation: number,
    currentGeneration: () => number
  ): boolean {
    if (currentGeneration() !== generation) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (currentGeneration() !== generation) { this.db.exec('ROLLBACK'); return false; }
      this.writeStepAndTools(sourceId, step, tools);
      if (sessionUpdate) this.upsertSession(sourceId, sessionUpdate, generation, generation);
      this.bumpAggregate(step.sessionId);
      this.bumpAggregate('global'); // panel list cursors must invalidate on live final-step commits
      this.setMeta('source_generation', String(generation));
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private stepRows(sessionId: string, limit?: number): StepMetrics[] {
    const stmts = this.statements();
    const rows = (limit === undefined
      ? stmts.stepsAll.all(sessionId, this.defaultSourceId())
      : stmts.stepsLimited.all(sessionId, this.defaultSourceId(), limit)) as Record<string, any>[];
    return rows.map((r) => ({
      messageId: r.message_id, sessionId: r.session_id, turnId: r.turn_id ?? null,
      agent: r.agent_id ?? null, providerId: r.provider_id ?? null, modelId: r.model_id ?? null,
      modelVariant: r.model_variant ?? null,
      timing: {
        created: r.created_at ?? null, firstToken: r.first_token_at ?? null,
        streamed: r.streamed_at ?? null, completed: r.completed_at ?? null
      },
      tokens: {
        input: r.input_tokens ?? null, output: r.output_tokens ?? null, reasoning: r.reasoning_tokens ?? null,
        cacheRead: r.cache_read_tokens ?? null, cacheWrite: r.cache_write_tokens ?? null
      },
      costUsd: r.cost_usd ?? null, costSource: r.cost_source ?? null, costKind: r.cost_kind ?? null,
      finish: r.finish ?? null, errorType: r.error_type ?? null, errorStatus: r.error_status ?? null,
      retryAttempt: r.retry_attempt ?? null, retryAt: r.retry_at ?? null,
      eventType: r.event_type ?? null,
      // Ordinary steps have no event tokens: do not allocate an all-null object.
      // Direct null checks avoid the temporary array; explicit zero still counts.
      ...(r.event_input_tokens !== null || r.event_output_tokens !== null
        || r.event_reasoning_tokens !== null || r.event_cache_read_tokens !== null
        || r.event_cache_write_tokens !== null
        ? {
          eventTokens: {
            input: r.event_input_tokens ?? null, output: r.event_output_tokens ?? null,
            reasoning: r.event_reasoning_tokens ?? null, cacheRead: r.event_cache_read_tokens ?? null,
            cacheWrite: r.event_cache_write_tokens ?? null
          }
        }
        : {}),
      eventCostUsd: r.event_cost_usd ?? null, eventStatus: r.event_status ?? null,
      outcome: r.outcome ?? undefined,
      persistence: (r.persistence ?? 'authoritative') as 'partial' | 'authoritative',
      eventAt: r.event_at ?? null,
      fieldHash: r.field_hash
    }));
  }

  steps(sessionId: string, limit: number): StepMetrics[] { return this.stepRows(sessionId, limit); }

  allSteps(sessionId: string): StepMetrics[] { return this.stepRows(sessionId); }

  sessionSnapshot(sessionId: string): SessionSnapshot | null {
    const r = this.statements().sessionGet.get(this.defaultSourceId(), sessionId) as Record<string, any> | undefined;
    if (!r) return null;
    return {
      sessionId: r.session_id, parentId: r.parent_id ?? null, projectId: r.project_id ?? null,
      createdAt: r.created_at ?? null,
      activityAt: r.activity_at ?? null, archived: Number(r.archived), deleted: Number(r.deleted),
      historyState: r.history_state, indexedCount: Number(r.indexed_count),
      oldestIndexedAt: r.oldest_indexed_at ?? null, newestIndexedAt: r.newest_indexed_at ?? null,
      costUsd: r.cum_cost_usd ?? null, input: r.cum_input ?? null, output: r.cum_output ?? null,
      reasoning: r.cum_reasoning ?? null, cacheRead: r.cum_cache_read ?? null,
      cacheWrite: r.cum_cache_write ?? null, observedAt: r.cum_observed_at ?? null,
      metadataObservedAt: r.metadata_observed_at ?? null,
      liveCaptureStart: r.live_capture_start ?? null
    };
  }

  defaultSourceId(): string { return this.getMeta('source_id') ?? 'default'; }

  /** Discovery membership upsert + global cursor invalidation in one transaction. */
  commitDiscoveryMembership(
    sourceId: string,
    snapshot: SessionSnapshot,
    generation: number,
    expectedGeneration: number,
    membershipChanged: boolean,
    currentGeneration: () => number
  ): boolean {
    if (currentGeneration() !== expectedGeneration) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (currentGeneration() !== expectedGeneration) { this.db.exec('ROLLBACK'); return false; }
      this.upsertSession(sourceId, snapshot, generation, expectedGeneration);
      if (membershipChanged) this.bumpAggregate('global');
      this.db.exec('COMMIT');
      return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** Batch commit for a backfill page, guarded by the source generation. */
  commitBackfillPage(
    sourceId: string,
    rows: Array<{ step: StepMetrics; tools: ToolRow[] }>,
    sessionId: string,
    generation: number,
    currentGeneration: () => number,
    activityTimes: number[] = [],
    extras: BackfillExtras = {}
  ): boolean {
    if (currentGeneration() !== generation) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (currentGeneration() !== generation) { this.db.exec('ROLLBACK'); return false; }
      // One page-level existence query replaces one prepare+query per row.
      const distinctIds = [...new Set(rows.map((row) => row.step.messageId))];
      const knownBefore = new Set<string>();
      if (distinctIds.length > 0) {
        const placeholders = distinctIds.map(() => '?').join(',');
        const found = this.db.prepare(
          `SELECT message_id FROM steps WHERE source_id=? AND session_id=? AND message_id IN (${placeholders})`
        ).all(sourceId, sessionId, ...distinctIds) as Array<{ message_id: string }>;
        for (const row of found) knownBefore.add(row.message_id);
      }
      const distinctFresh = distinctIds.filter((id) => !knownBefore.has(id)).length;
      for (const row of rows) this.writeStepAndTools(sourceId, row.step, row.tools);
      const stmts = this.statements();
      const users = extras.users ?? [];
      if (users.length > 0) {
        stmts.userInsert ??= this.db.prepare('INSERT OR IGNORE INTO user_boundaries(source_id,session_id,user_message_id,created_at) VALUES(?,?,?,?)');
        for (const user of users) stmts.userInsert.run(sourceId, sessionId, user.id, user.createdAt ?? null);
      }
      const compactions = extras.compactions ?? [];
      if (compactions.length > 0) {
        stmts.compactionUpsert ??= this.db.prepare(`INSERT INTO compaction_usage(
          source_id,session_id,message_id,observed_at,input_tokens,output_tokens,reasoning_tokens,
          cache_read_tokens,cache_write_tokens,cost_usd,cost_kind,field_hash
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(source_id,session_id,message_id) DO UPDATE SET
          observed_at=excluded.observed_at, input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
          reasoning_tokens=excluded.reasoning_tokens, cache_read_tokens=excluded.cache_read_tokens,
          cache_write_tokens=excluded.cache_write_tokens, cost_usd=excluded.cost_usd,
          cost_kind=excluded.cost_kind, field_hash=excluded.field_hash
        WHERE compaction_usage.field_hash <> excluded.field_hash`);
        for (const compaction of compactions) {
          stmts.compactionUpsert.run(sourceId, sessionId, compaction.messageId, compaction.observedAt,
            compaction.tokens.input, compaction.tokens.output, compaction.tokens.reasoning,
            compaction.tokens.cacheRead, compaction.tokens.cacheWrite, compaction.cost,
            compaction.cost !== null ? 'reported_or_estimated' : null,
            hashFields([compaction.tokens, compaction.cost, compaction.observedAt]));
        }
      }
      const retries = extras.retries ?? [];
      if (retries.length > 0) {
        stmts.retryInsert ??= this.db.prepare(`INSERT OR IGNORE INTO retry_events(
          source_id,record_id,event_id,dedupe_key,session_id,message_id,attempt,scheduled_at,error_type,error_status
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`);
        for (const retry of retries) {
          stmts.retryInsert.run(sourceId, retry.recordId, retry.eventId,
            `${sessionId}:${retry.messageId ?? ''}:${retry.attempt ?? ''}:${retry.scheduledAt ?? ''}`,
            sessionId, retry.messageId, retry.attempt, retry.scheduledAt, retry.errorType, retry.errorStatus);
        }
      }
      if (rows.length > 0 || activityTimes.length > 0) {
        const prior = this.sessionSnapshot(sessionId);
        const activityAt = [...rows.map((r) => r.step.timing.completed ?? r.step.timing.created), ...activityTimes]
          .filter((v): v is number => v !== null);
        const newest = activityAt.length ? Math.max(...activityAt) : null;
        const oldest = activityAt.length ? Math.min(...activityAt) : null;
        this.upsertSession(sourceId, {
          sessionId,
          parentId: prior?.parentId ?? null,
          projectId: prior?.projectId ?? null,
          createdAt: prior?.createdAt ?? null,
          activityAt: newest ?? prior?.activityAt ?? null,
          archived: prior?.archived ?? 0,
          deleted: prior?.deleted ?? 0,
          historyState: prior?.historyState ?? 'recent',
          indexedCount: (prior?.indexedCount ?? 0) + distinctFresh,
          oldestIndexedAt: prior?.oldestIndexedAt != null && oldest != null ? Math.min(prior.oldestIndexedAt, oldest) : (prior?.oldestIndexedAt ?? oldest),
          newestIndexedAt: newest ?? prior?.newestIndexedAt ?? null,
          costUsd: prior?.costUsd ?? null, input: prior?.input ?? null, output: prior?.output ?? null,
          reasoning: prior?.reasoning ?? null, cacheRead: prior?.cacheRead ?? null, cacheWrite: prior?.cacheWrite ?? null,
          observedAt: prior?.observedAt ?? null, metadataObservedAt: prior?.metadataObservedAt ?? null,
          liveCaptureStart: prior?.liveCaptureStart ?? null
        }, generation, generation);
      }
      // Per-session and global aggregate revisions move in the same transaction
      // as the indexed steps so opaque panel cursors invalidate atomically.
      this.bumpAggregate(sessionId);
      this.bumpAggregate('global');
      this.db.exec('COMMIT');
      return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** Root deletion tombstones every locally known descendant while retaining its metrics. */
  tombstoneTree(sourceId: string, rootId: string, generation: number, currentGeneration: () => number): string[] | null {
    if (currentGeneration() !== generation) return null;
    const ids: string[] = [];
    const seen = new Set<string>();
    const queue = [rootId];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      const children = this.statements().sessionByParent.all(sourceId, id) as Array<{ session_id: string }>;
      for (const child of children) queue.push(child.session_id);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (currentGeneration() !== generation) { this.db.exec('ROLLBACK'); return null; }
      for (const id of ids) {
        const existing = this.statements().sessionExists.get(sourceId, id);
        if (existing) this.db.prepare('UPDATE sessions SET deleted=1 WHERE source_id=? AND session_id=?').run(sourceId, id);
        else this.db.prepare('INSERT INTO sessions(source_id,session_id,deleted,history_state,indexed_count,field_hash) VALUES(?,?,1,?,0,?)')
          .run(sourceId, id, 'tombstoned', 'tombstone');
        this.bumpAggregate(id);
      }
      this.bumpAggregate('global');
      this.db.exec('COMMIT');
      return ids;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  setSessionHistoryState(sourceId: string, sessionId: string, complete: boolean): void {
    const snapshot = this.sessionSnapshot(sessionId);
    if (!snapshot) return;
    this.db.prepare('UPDATE sessions SET history_state=? WHERE source_id=? AND session_id=?')
      .run(complete ? 'complete' : 'partial', sourceId, sessionId);
  }

  /** Execution-lifecycle activity: null-aware max, generation-checked. */
  touchActivity(sourceId: string, sessionId: string, at: number | null, generation: number, currentGeneration: () => number): boolean {
    if (at === null || currentGeneration() !== generation) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (currentGeneration() !== generation) { this.db.exec('ROLLBACK'); return false; }
      const row = this.statements().sessionActivity.get(sourceId, sessionId) as { activity_at: number | null } | undefined;
      if (!row) { this.db.exec('ROLLBACK'); return false; }
      const prior = row.activity_at != null ? Number(row.activity_at) : null;
      const next = prior === null ? at : Math.max(prior, at);
      this.db.prepare('UPDATE sessions SET activity_at=? WHERE source_id=? AND session_id=?').run(next, sourceId, sessionId);
      this.bumpAggregate(sessionId);
      this.bumpAggregate('global');
      this.db.exec('COMMIT');
      return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  knownSessionIds(): string[] {
    const rows = this.statements().knownSessionIds.all(this.defaultSourceId()) as Array<{ session_id: string }>;
    return rows.map((row) => row.session_id);
  }

  recentSessions(limit: number, includeArchived: boolean): SessionSnapshot[] {
    const stmts = this.statements();
    const rows = (includeArchived ? stmts.recentSessionsWithArchived : stmts.recentSessions)
      .all(this.defaultSourceId(), limit) as Record<string, any>[];
    return rows.map((r) => ({
      sessionId: r.session_id, parentId: r.parent_id ?? null, projectId: r.project_id ?? null,
      createdAt: r.created_at ?? null, activityAt: r.activity_at ?? null,
      archived: Number(r.archived), deleted: Number(r.deleted), historyState: r.history_state,
      indexedCount: Number(r.indexed_count), oldestIndexedAt: r.oldest_indexed_at ?? null,
      newestIndexedAt: r.newest_indexed_at ?? null, costUsd: r.cum_cost_usd ?? null,
      input: r.cum_input ?? null, output: r.cum_output ?? null, reasoning: r.cum_reasoning ?? null,
      cacheRead: r.cum_cache_read ?? null, cacheWrite: r.cum_cache_write ?? null,
      observedAt: r.cum_observed_at ?? null, metadataObservedAt: r.metadata_observed_at ?? null,
      liveCaptureStart: r.live_capture_start ?? null
    }));
  }

  allSessions(includeArchived: boolean): SessionSnapshot[] {
    return this.recentSessions(10000, includeArchived);
  }

  stepsPage(sessionId: string, beforeId: string | null, limit: number): { items: StepMetrics[]; nextCursor: string | null; overflowCount: number } {
    const all = this.allSteps(sessionId);
    let start = 0;
    if (beforeId) {
      const index = all.findIndex((step) => step.messageId === beforeId);
      if (index >= 0) start = index + 1;
    }
    const items = all.slice(start, start + limit);
    const remaining = Math.max(0, all.length - start - items.length);
    return { items, nextCursor: items.length === limit && start + limit < all.length ? items[items.length - 1].messageId : null, overflowCount: remaining };
  }

  getSettings(fallback: { retentionDays: number | 'forever'; includeArchived: boolean; backfillLimit: number }) {
    const raw = this.getMeta('settings');
    if (!raw) return fallback;
    try { return { ...fallback, ...JSON.parse(raw) }; } catch { return fallback; }
  }

  setSettings(value: { retentionDays: number | 'forever'; includeArchived: boolean; backfillLimit: number }): void {
    this.setMeta('settings', JSON.stringify(value));
  }

  private normalizeJobRow(row: any): any {
    if (!row) return null;
    return { ...row, error_class: normalizeErrorClass(row.error_class) };
  }

  saveJob(job: { jobId: string; sessionId: string; scope: string; mode: string; state: string; currentSession: string | null; pagesCommitted: number; errorClass: string | null; updatedAt: number; trigger?: string; sessionsTotal?: number; sessionsCompleted?: number; startedAt?: number; finishedAt?: number | null }): void {
    this.db.prepare(`INSERT INTO jobs(job_id,source_id,session_id,scope,mode,trigger,state,current_session,pages_committed,
      sessions_total,sessions_completed,error_class,started_at,finished_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET
      state=excluded.state, current_session=excluded.current_session, pages_committed=excluded.pages_committed,
      sessions_total=excluded.sessions_total, sessions_completed=excluded.sessions_completed,
      error_class=excluded.error_class, started_at=excluded.started_at, finished_at=excluded.finished_at,
      updated_at=excluded.updated_at`)
      .run(job.jobId, this.defaultSourceId(), job.sessionId, job.scope, job.mode,
        job.trigger ?? 'manual', job.state, job.currentSession, job.pagesCommitted,
        job.sessionsTotal ?? 0, job.sessionsCompleted ?? 0,
        normalizeErrorClass(job.errorClass), job.startedAt ?? 0, job.finishedAt ?? null, job.updatedAt);
  }

  getJob(jobId: string, sourceId: string = this.defaultSourceId()): any | null {
    return this.normalizeJobRow(this.db.prepare('SELECT * FROM jobs WHERE job_id=? AND source_id=?').get(jobId, sourceId) ?? null);
  }

  /** Bounded projection: SQL returns at most 10 rows plus a separate total. */
  listJobs(sourceId: string = this.defaultSourceId(), limit = 10): { items: any[]; total: number } {
    const rows = this.db.prepare(`SELECT * FROM jobs WHERE source_id=?
      ORDER BY CASE WHEN state IN ('queued','running','paused') THEN 0 ELSE 1 END,
      updated_at DESC, job_id DESC LIMIT ?`).all(sourceId, limit) as any[];
    const totalRow = this.db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE source_id=?').get(sourceId) as { n: number };
    return { items: rows.map((row) => this.normalizeJobRow(row)), total: Number(totalRow.n) };
  }

  /** Bounded latest-job lookup for a session/scope. */
  getJobsForSession(sessionId: string, scope: string, sourceId: string = this.defaultSourceId(), limit = 10): any[] {
    const rows = this.db.prepare(`SELECT * FROM jobs WHERE source_id=? AND session_id=? AND scope=?
      ORDER BY updated_at DESC, job_id DESC LIMIT ?`).all(sourceId, sessionId, scope, limit) as any[];
    return rows.map((row) => this.normalizeJobRow(row));
  }

  getCurrentHostSession(sourceId: string = this.defaultSourceId()): string | null {
    return this.getMeta(`source_current_host_session:${sourceId}`);
  }

  setCurrentHostSession(sessionId: string, sourceId: string = this.defaultSourceId()): boolean {
    const prior = this.getCurrentHostSession(sourceId);
    if (prior === sessionId) return false;
    this.setMeta(`source_current_host_session:${sourceId}`, sessionId);
    return true;
  }

  findJob(sessionId: string, scope: string, mode: string, sourceId: string = this.defaultSourceId()): any | null {
    return this.normalizeJobRow(this.db.prepare('SELECT * FROM jobs WHERE session_id=? AND scope=? AND mode=? AND source_id=? ORDER BY updated_at DESC, job_id DESC LIMIT 1')
      .get(sessionId, scope, mode, sourceId) ?? null);
  }

  /** Active job for a session/scope, independent of recent/full mode. */
  findActiveJob(sessionId: string, scope: string, sourceId: string = this.defaultSourceId()): any | null {
    return this.normalizeJobRow(this.db.prepare("SELECT * FROM jobs WHERE session_id=? AND scope=? AND source_id=? AND state IN ('queued','running','paused') ORDER BY updated_at DESC, job_id DESC LIMIT 1")
      .get(sessionId, scope, sourceId) ?? null);
  }

  activeJobs(sourceId: string = this.defaultSourceId()): any[] {
    return (this.db.prepare("SELECT * FROM jobs WHERE source_id=? AND state IN ('queued','running') ORDER BY updated_at DESC, job_id DESC").all(sourceId) as any[])
      .map((row) => this.normalizeJobRow(row));
  }

  /**
   * Atomically move to a new source namespace. Old rows/jobs/chains stay in the
   * old namespace; only the meta pointers and global revision move.
   */
  rotateSource(oldId: string, newId: string, anchors: string[], projects: string[], generation: number): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO sources(source_id,fingerprint,anchors_json,project_ids_json,generation,first_seen_at,last_seen_at) VALUES(?,?,?,?,?,?,?)')
        .run(newId, 'rotated', JSON.stringify(anchors), JSON.stringify(projects), generation, Date.now(), Date.now());
      // Retire the old namespace: its jobs can never resume under the new source.
      this.db.prepare('UPDATE sources SET last_seen_at=? WHERE source_id=?').run(Date.now(), oldId);
      this.db.prepare("UPDATE jobs SET state='paused', error_class='SOURCE_ROTATED', updated_at=? WHERE source_id=? AND state IN ('queued','running')")
        .run(Date.now(), oldId);
      this.setMeta('source_id', newId);
      this.setMeta('source_anchors', JSON.stringify(anchors));
      this.setMeta('source_projects', JSON.stringify(projects));
      this.setMeta('source_generation', String(generation));
      this.bumpAggregate('global');
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  saveChain(chain: { sessionId: string; chainId: string; cursor: string | null; filtersJson: string; complete: boolean; updatedAt: number }): void {
    this.db.prepare(`INSERT INTO sync_state(source_id,session_id,chain_id,cursor,filters_json,complete,updated_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_id,session_id,chain_id) DO UPDATE SET
      cursor=excluded.cursor, filters_json=excluded.filters_json, complete=excluded.complete, updated_at=excluded.updated_at`)
      .run(this.defaultSourceId(), chain.sessionId, chain.chainId, chain.cursor, chain.filtersJson, chain.complete ? 1 : 0, chain.updatedAt);
  }

  getChain(sessionId: string, chainId: string): any | null {
    const row = this.statements().chainGet.get(this.defaultSourceId(), sessionId, chainId) as Record<string, any> | undefined;
    if (!row) return null;
    // Keep the raw row shape (including integer `complete`) for existing callers,
    // and add the camelCase alias so a resumed walk keeps its head IDs.
    return { ...row, filtersJson: row.filters_json ?? '' };
  }

  deleteChains(sessionId: string): void {
    this.db.prepare('DELETE FROM sync_state WHERE source_id=? AND session_id=?').run(this.defaultSourceId(), sessionId);
  }

  /** Invalidate one directional chain only, inside the caller's transaction. */
  deleteChain(sessionId: string, chainId: string): void {
    this.db.prepare('DELETE FROM sync_state WHERE source_id=? AND session_id=? AND chain_id=?')
      .run(this.defaultSourceId(), sessionId, chainId);
  }

  clearAllMetrics(): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of ['steps', 'tools', 'turns', 'user_boundaries', 'sessions', 'sync_state', 'jobs', 'retry_events', 'execution_events', 'compaction_usage']) {
        this.db.exec(`DELETE FROM ${table}`);
      }
      // Preserve source identity/generation so in-memory SourceState stays consistent.
      this.db.exec("DELETE FROM meta WHERE key NOT LIKE 'source_%'");
      this.db.exec('COMMIT');
      this.checkpoint();
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  allTools(sessionId: string): ToolRow[] {
    const rows = this.statements().toolsForSession.all(sessionId, this.defaultSourceId()) as Record<string, any>[];
    return rows.map((r) => ({
      messageId: r.message_id,
      toolId: r.tool_id, name: r.name ?? null, createdAt: r.created_at ?? null,
      ranAt: r.ran_at ?? null, completedAt: r.completed_at ?? null,
      status: r.status ?? null, executed: Number(r.executed),
      errorType: r.error_type ?? null, errorStatus: r.error_status ?? null
    }));
  }

  userBoundaries(sessionId: string): Array<{ userMessageId: string; createdAt: number }> {
    const rows = this.statements().boundariesForSession.all(sessionId, this.defaultSourceId()) as Record<string, any>[];
    return rows.map((r) => ({ userMessageId: r.user_message_id, createdAt: Number(r.created_at) }));
  }

  compactionUsage(sessionId: string): Array<{ messageId: string; observedAt: number | null; tokens: TokenFields; costUsd: number | null }> {
    const rows = this.statements().compactionsForSession.all(sessionId, this.defaultSourceId()) as Record<string, any>[];
    return rows.map((r) => ({
      messageId: r.message_id, observedAt: r.observed_at ?? null,
      tokens: {
        input: r.input_tokens ?? null, output: r.output_tokens ?? null, reasoning: r.reasoning_tokens ?? null,
        cacheRead: r.cache_read_tokens ?? null, cacheWrite: r.cache_write_tokens ?? null
      },
      costUsd: r.cost_usd ?? null
    }));
  }

  retries(sessionId: string): Array<{ recordId: string; eventId: string | null; sessionId: string; messageId: string | null; attempt: number | null; scheduledAt: number | null; errorType: string | null; errorStatus: number | null }> {
    const rows = this.statements().retriesForSession.all(sessionId, this.defaultSourceId()) as Record<string, any>[];
    return rows.map((r) => ({
      recordId: r.record_id, eventId: r.event_id ?? null, sessionId,
      messageId: r.message_id ?? null,
      attempt: r.attempt ?? null, scheduledAt: r.scheduled_at ?? null,
      errorType: r.error_type ?? null, errorStatus: r.error_status ?? null
    }));
  }

  executionEvents(sessionId: string): Array<{ recordId: string; eventId: string | null; sessionId: string; kind: string; at: number | null; errorType: string | null; errorStatus: number | null }> {
    const rows = this.statements().executionsForSession.all(sessionId, this.defaultSourceId()) as Record<string, any>[];
    return rows.map((r) => ({
      recordId: r.record_id, eventId: r.event_id ?? null, sessionId, kind: r.kind,
      at: r.at ?? null, errorType: r.error_type ?? null, errorStatus: r.error_status ?? null
    }));
  }

  addLiveEvent(sourceId: string, sessionId: string, recordId: string, eventId: string | null, kind: string, at: number | null, errorType: string | null, errorStatus: number | null, generation: number, currentGeneration: () => number, messageId: string | null = null, attempt: number | null = null): boolean {
    if (currentGeneration() !== generation) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (currentGeneration() !== generation) { this.db.exec('ROLLBACK'); return false; }
      if (kind === 'session.retry.scheduled') {
        // Semantic key matches historical retry objects so live/historical duplicates collapse.
        const dedupeKey = messageId
          ? `${sessionId}:${messageId}:${attempt ?? ''}:${at ?? ''}`
          : (eventId ?? recordId);
        this.db.prepare(`INSERT OR IGNORE INTO retry_events(
          source_id,record_id,event_id,dedupe_key,session_id,message_id,attempt,scheduled_at,error_type,error_status
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(sourceId, recordId, eventId, dedupeKey, sessionId, messageId, attempt, at, errorType, errorStatus);
      } else {
        this.db.prepare(`INSERT OR IGNORE INTO execution_events(source_id,record_id,event_id,session_id,kind,at,error_type,error_status)
          VALUES(?,?,?,?,?,?,?,?)`).run(sourceId, recordId, eventId, sessionId, kind, at, errorType, errorStatus);
      }
      this.bumpAggregate(sessionId);
      this.bumpAggregate('global');
      this.db.exec('COMMIT');
      return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** Retention uses persisted real activity, never Session.Info.time.updated. */
  applyRetention(retentionDays: number | 'forever'): number {
    if (retentionDays === 'forever' || !Number.isFinite(retentionDays)) return 0;
    const cutoff = Date.now() - Math.floor(retentionDays) * 86_400_000;
    const sourceId = this.defaultSourceId();
    const rows = this.db.prepare('SELECT session_id FROM sessions WHERE source_id=? AND activity_at IS NOT NULL AND activity_at < ?')
      .all(sourceId, cutoff) as Array<{ session_id: string }>;
    if (rows.length === 0) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { session_id } of rows) {
        for (const table of ['steps', 'tools', 'turns', 'user_boundaries', 'compaction_usage', 'retry_events', 'execution_events', 'sync_state', 'jobs']) {
          this.db.prepare(`DELETE FROM ${table} WHERE source_id=? AND session_id=?`).run(sourceId, session_id);
        }
        this.db.prepare('DELETE FROM sessions WHERE source_id=? AND session_id=?').run(sourceId, session_id);
      }
      for (const { session_id } of rows) this.bumpAggregate(session_id);
      this.bumpAggregate('global');
      this.db.exec('COMMIT');
      this.checkpoint();
      return rows.length;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  checkpoint(): void { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); }

  close(): void { this.checkpoint(); this.db.close(); }
}

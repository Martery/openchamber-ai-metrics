import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store, type SessionSnapshot } from '../../src/service/store';
import { handleApi, type ApiContext } from '../../src/service/api';
import { decodeCursor } from '../../src/shared/cursors';
import type { FailureEventDTO, Page, StepRowDTO, SummaryDTO, TreeRowDTO } from '../../src/shared/contracts';
import type { GroupBreakdown } from '../../src/shared/contracts';

function snap(id: string, parentId: string | null): SessionSnapshot {
  return {
    sessionId: id, parentId, projectId: 'p', createdAt: 1, activityAt: 100,
    archived: 0, deleted: 0, historyState: 'partial', indexedCount: 1,
    oldestIndexedAt: 1, newestIndexedAt: 200, costUsd: null, input: null, output: null,
    reasoning: null, cacheRead: null, cacheWrite: null, observedAt: null
  };
}

function stepOf(id: string, sessionId: string, agent: string, created: number, ttft: number, input: number, cost: number, errorType: string | null = null) {
  return {
    messageId: id, sessionId, turnId: null, agent, providerId: 'opencode', modelId: 'm', modelVariant: null,
    timing: { created, firstToken: created + ttft, streamed: created + 200, completed: created + 300 },
    tokens: { input, output: 40, reasoning: 10, cacheRead: 30, cacheWrite: 10 },
    costUsd: cost, costSource: 'assistant_message' as const, costKind: 'reported_or_estimated' as const,
    finish: 'stop', errorType, errorStatus: null, fieldHash: id
  };
}

function context(store: Store): ApiContext {
  return {
    store, source: { sourceId: 'src', generationValue: 1, changed: false } as any,
    live: { watch: () => {} } as any,
    backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
    localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
  };
}

describe('Stage 5 metric and detail DTOs', () => {
  it('reports the aggregate token split, cache hit rate and structured failure rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-s5dto-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap('ses_1', null), 1, 1);
      store.commitBackfillPage('src', [
        { step: stepOf('msg_a', 'ses_1', 'build', 1000, 50, 100, 0.01), tools: [] },
        { step: stepOf('msg_b', 'ses_1', 'build', 2000, 80, 200, 0.02, 'rate_limit'), tools: [] }
      ], 'ses_1', 1, () => 1, [], {
        retries: [{ recordId: 'r1', eventId: null, messageId: 'msg_a', attempt: 2, scheduledAt: 2500, errorType: 'rate_limit', errorStatus: 429 }]
      });
      store.addLiveEvent('src', 'ses_1', 'e1', 'ev_1', 'session.execution.interrupted', 2600,
        'interrupted', null, 1, () => 1);
      const ctx = context(store);
      const summary = (handleApi('GET', '/v1/session/ses_1', new URLSearchParams(), ctx) as any).data as SummaryDTO;

      expect(summary.tokenComposition.input.value).toBe(300);
      expect(summary.tokenComposition.output.value).toBe(80);
      expect(summary.tokenComposition.reasoning.value).toBe(20);
      expect(summary.tokenComposition.cacheRead.value).toBe(60);
      expect(summary.tokenComposition.cacheWrite.value).toBe(20);
      expect(summary.tokenComposition.cacheHitRate.value).toBeCloseTo(60 / 380, 5);
      expect(summary.tokenComposition.input.coverage).toMatchObject({ known: 2, total: 2 });

      expect(summary.failureEvents.map((event) => event.kind)).toEqual(
        expect.arrayContaining(['retry', 'execution_interrupted', 'step_failed'])
      );
      expect(summary.failureEvents[0].sessionId).toBe('ses_1');
      expect(JSON.stringify(summary.failureEvents)).not.toMatch(/secret|password/i);
      for (const event of summary.failureEvents) {
        expect(Object.keys(event).sort()).toEqual([
          'agent', 'at', 'attempt', 'errorStatus', 'errorType', 'kind', 'model', 'sessionId'
        ]);
        expect(event.errorType ?? '').not.toMatch(/secret|password|body/i);
      }
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('exposes the full per-step token split and tree agent/state without message content', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-s5step-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap('ses_root', null), 1, 1);
      store.upsertSession('src', snap('ses_child', 'ses_root'), 1, 1);
      store.commitBackfillPage('src', [
        { step: stepOf('msg_ok', 'ses_root', 'build', 1000, 50, 100, 0.01), tools: [] },
        { step: stepOf('msg_bad', 'ses_child', 'general', 2000, 80, 200, 0.02, 'tool_error'), tools: [] }
      ], 'ses_child', 1, () => 1);
      // Commit the root step into its own session bucket for tree agent resolution.
      store.commitBackfillPage('src', [{ step: stepOf('msg_ok', 'ses_root', 'build', 1000, 50, 100, 0.01), tools: [] }],
        'ses_root', 1, () => 1);
      const ctx = context(store);
      const steps = (handleApi('GET', '/v1/session/ses_child/steps', new URLSearchParams('limit=10'), ctx) as any).data as Page<StepRowDTO>;
      expect(steps.items[0]).toMatchObject({
        inputTokens: 200, outputTokens: 40, reasoningTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 10
      });
      const tree = (handleApi('GET', '/v1/session/ses_root/tree', new URLSearchParams('scope=tree&limit=10'), ctx) as any).data as Page<TreeRowDTO>;
      const child = tree.items.find((row) => row.sessionId === 'ses_child')!;
      expect(child.agent).toBe('general');
      expect(child.state).toBe('failed');
      expect(tree.items.find((row) => row.sessionId === 'ses_root')?.state).toBe('idle');
      const raw = JSON.stringify(tree.items);
      expect(raw).not.toMatch(/assistant text|secret/i);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('Stage 5 breakdown sorting', () => {
  it('sorts groups server-side and rejects a cursor bound to a different sort', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-s5sort-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap('ses_1', null), 1, 1);
      store.commitBackfillPage('src', [
        { step: stepOf('msg_a1', 'ses_1', 'alpha', 1000, 50, 100, 0.01), tools: [] },
        { step: stepOf('msg_a2', 'ses_1', 'alpha', 2000, 60, 100, 0.01), tools: [] },
        { step: stepOf('msg_b', 'ses_1', 'beta', 3000, 150, 900, 0.05), tools: [] }
      ], 'ses_1', 1, () => 1);
      const ctx = context(store);
      const get = (sort: string, cursor?: string) => {
        const params = new URLSearchParams(`kind=agents&limit=1&sort=${sort}`);
        if (cursor) params.set('cursor', cursor);
        return (handleApi('GET', '/v1/session/ses_1/breakdowns', params, ctx) as any).data as Page<GroupBreakdown>;
      };
      const byCost = get('cost');
      const bySteps = get('steps');
      const byTokens = get('tokens');
      const byLatency = get('latency');
      expect(byCost.items[0].label).toBe('beta');
      expect(bySteps.items[0].label).toBe('alpha');
      expect(byTokens.items[0].label).toBe('beta');
      expect(byLatency.items[0].label).toBe('beta');
      expect(byCost.nextCursor).not.toBeNull();
      // A cursor encoded for cost must not silently page a tokens-sorted list.
      expect(decodeCursor(byCost.nextCursor, {
        sourceId: 'src', kind: 'breakdowns', scope: 'own', revision: '0', sourceGeneration: '1',
        settings: JSON.stringify(ctx.backfill.settings), filter: 'agents', sort: 'tokens'
      })).toBeNull();
      expect(get('tokens', byCost.nextCursor!).items[0].label).toBe(byTokens.items[0].label);
      // Tools/failures do not bind sort, so their cursors are unaffected by sort params.
      const tools = (handleApi('GET', '/v1/session/ses_1/breakdowns', new URLSearchParams('kind=tools&sort=latency&limit=1'), ctx) as any).data as Page<unknown>;
      expect(tools.nextCursor).toBeNull();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('Stage 5 recovery sequences', () => {
  it('reports idle after started → succeeded, not active', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-s5start-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap('ses_root', null), 1, 1);
      store.addLiveEvent('src', 'ses_root', 'e1', null, 'session.execution.started', 1000, null, null, 1, () => 1);
      store.addLiveEvent('src', 'ses_root', 'e2', null, 'session.execution.succeeded', 2000, null, null, 1, () => 1);
      const ctx = context(store);
      const tree = (handleApi('GET', '/v1/session/ses_root/tree', new URLSearchParams('scope=tree&limit=10'), ctx) as any).data as Page<TreeRowDTO>;
      expect(tree.items.find((row) => row.sessionId === 'ses_root')?.state).toBe('idle');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('reports idle after failed → recovered across execution and step events', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-s5recover-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap('ses_root', null), 1, 1);
      store.addLiveEvent('src', 'ses_root', 'e1', null, 'session.execution.failed', 1000, 'rate_limit', 429, 1, () => 1);
      store.addLiveEvent('src', 'ses_root', 'e2', null, 'session.execution.succeeded', 2000, null, null, 1, () => 1);
      store.commitBackfillPage('src', [
        { step: stepOf('msg_bad', 'ses_root', 'build', 3000, 50, 100, 0.01, 'tool_error'), tools: [] },
        { step: stepOf('msg_good', 'ses_root', 'build', 4000, 50, 100, 0.01), tools: [] }
      ], 'ses_root', 1, () => 1);
      const ctx = context(store);
      const tree = (handleApi('GET', '/v1/session/ses_root/tree', new URLSearchParams('scope=tree&limit=10'), ctx) as any).data as Page<TreeRowDTO>;
      expect(tree.items.find((row) => row.sessionId === 'ses_root')?.state).toBe('idle');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('preserves known tool errorStatus and execution model in structured failure rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-s5fields-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap('ses_root', null), 1, 1);
      store.commitBackfillPage('src', [{
        step: stepOf('msg_ok', 'ses_root', 'build', 1000, 50, 100, 0.01),
        tools: [{
          messageId: 'msg_ok', toolId: 't1', name: 'Bash', createdAt: 1100, ranAt: 1200,
          completedAt: 1300, status: 'error', executed: 1, errorType: 'tool_error', errorStatus: 503
        }]
      }], 'ses_root', 1, () => 1);
      store.addLiveEvent('src', 'ses_root', 'e1', null, 'session.execution.failed', 1400, 'rate_limit', 429, 1, () => 1);
      const ctx = context(store);
      const summary = (handleApi('GET', '/v1/session/ses_root', new URLSearchParams(), ctx) as any).data as SummaryDTO;
      const tool = summary.failureEvents.find((event) => event.kind === 'tool_failed')!;
      expect(tool.errorStatus).toBe(503);
      const execution = summary.failureEvents.find((event) => event.kind === 'execution_failed')!;
      expect(execution.errorStatus).toBe(429);
      expect(execution.model).toBe('opencode/m');
      // The 1400 execution failure is the newest event, so it wins over the 1300 tool failure.
      const tree = (handleApi('GET', '/v1/session/ses_root/tree', new URLSearchParams('scope=tree&limit=10'), ctx) as any).data as Page<TreeRowDTO>;
      expect(tree.items.find((row) => row.sessionId === 'ses_root')?.state).toBe('failed');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

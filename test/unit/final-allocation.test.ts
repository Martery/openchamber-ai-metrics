import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { handleApi, type ApiContext } from '../../src/service/api';
import { Store, type SessionSnapshot } from '../../src/service/store';
import { aggregateSteps } from '../../src/shared/metrics';
import { measure } from '../../src/shared/coverage';
import { failureSummary } from '../../src/shared/retries';
import { stepToolOccupied } from '../../src/shared/tools';
import type { SummaryDTO } from '../../src/shared/contracts';

const N = 117;
const snap = (id: string, complete = true): SessionSnapshot => ({
  sessionId: id, parentId: null, projectId: 'p', createdAt: 1, activityAt: 1000,
  archived: 0, deleted: 0, historyState: complete ? 'complete' : 'partial',
  indexedCount: N, oldestIndexedAt: 1, newestIndexedAt: 1000,
  costUsd: 0.5, input: 10, output: 5, reasoning: 1, cacheRead: 2, cacheWrite: 0, observedAt: 1000
});
const step = (i: number, timing?: Partial<{ created: number; firstToken: number; streamed: number; completed: number }>) => ({
  messageId: `msg_${i}`, sessionId: 'ses_root', turnId: null, agent: 'build',
  providerId: 'opencode', modelId: 'm', modelVariant: null,
  timing: { created: 100 + i, firstToken: 150 + i, streamed: 200 + i, completed: 260 + i, ...timing },
  tokens: { input: 10, output: 5, reasoning: 1, cacheRead: 2, cacheWrite: 0 },
  costUsd: 0.01, costSource: 'assistant_message' as const,
  costKind: 'reported_or_estimated' as const, finish: 'stop',
  errorType: null, errorStatus: null, fieldHash: `h_${i}`
});

function setup(steps: ReturnType<typeof step>[], snapshot: SessionSnapshot | null = snap('ses_root')) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-final-alloc-'));
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  const ctx: ApiContext = {
    store, source: { sourceId: 'src', generationValue: 3, changed: false } as any,
    live: { queueDepth: 0, lastEventAt: null, lastResyncAt: null } as any,
    backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
    localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
  };
  if (snapshot) store.upsertSession('src', snapshot, 1, 1);
  for (const s of steps) store.commitFinalStep('src', s as any, [], null, 1, () => 1);
  return { dir, store, ctx };
}

const summaryOf = (ctx: ApiContext): SummaryDTO => {
  const response = handleApi('GET', '/v1/session/ses_root', new URLSearchParams('scope=own'), ctx) as any;
  if (!response.ok) throw new Error(response.error.code);
  return response.data as SummaryDTO;
};

describe('final allocation fast paths — DTO equality', () => {
  it('117 steps with no tools/retries/executions preserve aggregates, cost, failures, latest, history and versions', () => {
    const steps = Array.from({ length: N }, (_, i) => step(i));
    const { dir, store, ctx } = setup(steps);
    try {
      const s = summaryOf(ctx);
      const agg = aggregateSteps(steps.map((x) => ({ tokens: x.tokens, timing: x.timing })));
      expect(s.indexedSteps).toBe(N);
      expect(s.tokenComposition.input).toEqual(agg.inputTokens);
      expect(s.tokenComposition.output).toEqual(agg.outputTokens);
      expect(s.tokenComposition.reasoning).toEqual(agg.reasoningTokens);
      expect(s.tokenComposition.cacheRead).toEqual(agg.cacheReadTokens);
      expect(s.tokenComposition.cacheWrite).toEqual(agg.cacheWriteTokens);
      expect(s.tokenComposition.cacheHitRate).toEqual(agg.cacheHitRate);
      expect(s.avgTtftMs).toEqual(agg.avgTtftMs);
      expect(s.generatedTps).toEqual(agg.generatedTps);
      expect(s.streamMs).toEqual(agg.streamMs);
      expect(s.afterStreamMs).toEqual(agg.afterStreamMs);
      expect(s.dataQualityCount).toBe(agg.dataQualityCount);
      // Cumulative snapshot takes precedence over the step aggregate.
      expect(s.totalTokens).toEqual(measure(18, 1, 1, true));
      expect(s.sessionRecordedCost.value).toBe(0.5);
      expect(s.costLabel).toBe('Session recorded total');
      expect(s.failures).toEqual(failureSummary([], [], 0, 0,
        { known: N, total: N, complete: true }, false, N, 0));
      expect(s.failureEvents).toEqual([]);
      expect(s.latestSteps.map((x) => x.messageId)).toEqual(['msg_116', 'msg_115', 'msg_114', 'msg_113', 'msg_112']);
      expect(s.latestSteps[0].ttftMs).toEqual(agg.avgTtftMs.value === null ? null : 50);
      expect(s.historyCoverage).toMatchObject({ mode: null, discoveredSessions: 1, completeSessions: 1, complete: true });
      expect(s.historyComplete).toBe(true);
      expect(s.aggregateVersion).toBe(store.aggregateVersion('global'));
      expect(s.sourceGeneration).toBe(3);
      expect(s.toolOccupiedMs).toEqual(measure(0, N, N, true));
      expect(s.otherAfterStreamMs).toEqual(measure(N * 60, N, N, true));
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('valid, zero-duration, missing and invalid timing use the exact residual predicate', () => {
    const steps = [
      step(0), // valid 60 ms
      step(1, { created: 200, firstToken: 200, streamed: 300, completed: 300 }), // zero duration
      step(2, { created: 300, firstToken: null as any, streamed: null as any, completed: null as any }), // missing
      step(3, { created: 400, firstToken: 450, streamed: 600, completed: 500 }) // invalid (completed < streamed)
    ];
    const { dir, store, ctx } = setup(steps);
    try {
      const s = summaryOf(ctx);
      const occupancy = steps.map((x) => stepToolOccupied([], x.timing.streamed, x.timing.completed));
      const occupiedKnown = occupancy.filter((o) => o.totalAvailable).length;
      const afterKnown = occupancy.filter((o) => o.residualAvailable && o.otherAfterStreamMs !== null).length;
      expect(s.toolOccupiedMs).toEqual(measure(0, occupiedKnown, 4, true && occupiedKnown === 4));
      expect(s.otherAfterStreamMs).toEqual(measure(
        afterKnown ? occupancy.reduce((sum, o) => sum + (o.otherAfterStreamMs ?? 0), 0) : null,
        afterKnown, 4, true));
      expect(afterKnown).toBe(2); // valid + zero-duration
      expect(occupancy[3].residualAvailable).toBe(false);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('zero steps and partial history keep measure/coverage semantics', () => {
    const { dir, store, ctx } = setup([], snap('ses_root', false));
    try {
      const s = summaryOf(ctx);
      expect(s.indexedSteps).toBe(0);
      expect(s.failureEvents).toEqual([]);
      expect(s.failures.retries).toBe(0);
      expect(s.historyComplete).toBe(false);
      expect(s.toolOccupiedMs).toEqual(measure(null, 0, 0, false));
      expect(s.otherAfterStreamMs).toEqual(measure(null, 0, 0, false));
      expect(s.latestSteps).toEqual([]);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('explicit-zero event tokens are preserved by the direct-null fast path', () => {
    const { dir, store, ctx } = setup([]);
    try {
      store.commitFinalStep('src', {
        ...step(0),
        eventTokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
      } as any, [], null, 1, () => 1);
      const rows = store.allSteps('ses_root');
      expect(rows[0].eventTokens).toEqual({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
      const ordinary = step(1);
      store.commitFinalStep('src', ordinary as any, [], null, 1, () => 1);
      const rows2 = store.allSteps('ses_root');
      expect('eventTokens' in rows2.find((r) => r.messageId === 'msg_1')!).toBe(false);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

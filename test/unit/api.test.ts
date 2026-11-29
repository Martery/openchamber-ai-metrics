import { describe, expect, it } from 'vitest';
import { handleApi, type ApiContext } from '../../src/service/api';
import type { SessionSnapshot } from '../../src/service/store';
import type { StepMetrics } from '../../src/shared/contracts';

function step(cost: number | null, id: string): StepMetrics {
  return {
    messageId: id, sessionId: 'ses_test', turnId: null, agent: 'build',
    providerId: 'opencode', modelId: 'm', modelVariant: null,
    timing: { created: 1000, firstToken: 1500, streamed: 3500, completed: 5000 },
    tokens: { input: 100, output: 40, reasoning: 10, cacheRead: 30, cacheWrite: 10 },
    costUsd: cost, costSource: cost !== null ? 'assistant_message' : null,
    costKind: cost !== null ? 'reported_or_estimated' : null,
    finish: 'stop', errorType: null, errorStatus: null, fieldHash: id
  };
}

function context(snapshot: SessionSnapshot | null, steps: StepMetrics[]): ApiContext {
  return {
    store: {
      sessionSnapshot: () => snapshot,
      allSteps: () => steps,
      aggregateVersion: () => 1,
      getChain: () => null
    } as any,
    source: { generationValue: 1, changed: false } as any,
    live: { queueDepth: 0, lastEventAt: null, lastResyncAt: null } as any,
    backfill: {
      settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 },
      touch: () => {}, getJob: () => null, start: () => ({ jobId: 'j1', resumed: false }),
      cancel: () => true
    } as any,
    localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
  };
}

const snapshot = (cost: number | null, historyState = 'complete'): SessionSnapshot => ({
  sessionId: 'ses_test', parentId: null, projectId: null, createdAt: 1,
  activityAt: 5000, archived: 0, deleted: 0, historyState,
  indexedCount: 1, oldestIndexedAt: 1, newestIndexedAt: 5000,
  costUsd: cost, input: 100, output: 40, reasoning: 10, cacheRead: 30, cacheWrite: 10,
  observedAt: 5000
});

function summary(snapshotValue: SessionSnapshot | null, steps: StepMetrics[]) {
  const response = handleApi('GET', '/v1/session/ses_test', new URLSearchParams('scope=own'), context(snapshotValue, steps));
  if (!response.ok) throw new Error(response.error.code);
  return response.data as any;
}

describe('cost coverage in the summary API', () => {
  it('uses full coverage for a cumulative snapshot even when step cost is missing', () => {
    const s = summary(snapshot(0.03), [step(null, 'm1')]);
    expect(s.sessionRecordedCost.value).toBe(0.03);
    expect(s.sessionRecordedCost.coverage).toEqual({ known: 1, total: 1, complete: true });
    expect(s.costLabel).toBe('Session recorded total');
    expect(s.costSource).toBe('session_cumulative');
  });

  it('reports step-known over total for an indexed fallback', () => {
    const s = summary(null, [step(0.02, 'm1'), step(null, 'm2')]);
    expect(s.sessionRecordedCost.value).toBe(0.02);
    expect(s.sessionRecordedCost.coverage).toEqual({ known: 1, total: 2, complete: false });
    expect(s.costLabel).toBe('Indexed recorded cost');
    expect(s.costSource).toBe('indexed_recorded');
  });

  it('keeps an explicitly recorded zero distinct from unavailable', () => {
    const s = summary(null, [step(0, 'm1')]);
    expect(s.sessionRecordedCost.value).toBe(0);
    expect(s.sessionRecordedCost.coverage).toEqual({ known: 1, total: 1, complete: false });
  });

  it('returns unavailable when neither source has a cost', () => {
    const s = summary(null, []);
    expect(s.sessionRecordedCost.value).toBeNull();
    expect(s.sessionRecordedCost.coverage).toEqual({ known: 0, total: 0, complete: false });
    expect(s.costLabel).toBe('Recorded cost unavailable');
    expect(s.costKind).toBeNull();
  });
});

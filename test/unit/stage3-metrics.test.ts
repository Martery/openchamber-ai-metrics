import { describe, expect, it } from 'vitest';
import { aggregateSteps } from '../../src/shared/metrics';
import { nearestRank, stepToolOccupied, toolBreakdown, unionMs, type ToolRecord } from '../../src/shared/tools';
import { assignTurn, groupTurns } from '../../src/shared/turns';
import { dedupeRetries, failureSummary, type RetryRecord } from '../../src/shared/retries';
import { reconcileCost } from '../../src/shared/cost';
import type { StepTiming, TokenFields } from '../../src/shared/contracts';

const tokens1: TokenFields = { input: 1000, output: 400, reasoning: 100, cacheRead: 300, cacheWrite: 100 };
const timing1: StepTiming = { created: 1000, firstToken: 1500, streamed: 3500, completed: 5000 };
const tokens2: TokenFields = { input: 500, output: 200, reasoning: 0, cacheRead: 200, cacheWrite: 0 };
const timing2: StepTiming = { created: 6000, firstToken: 6200, streamed: 7000, completed: 7100 };

describe('SPEC 20.1 combined golden fixture', () => {
  it('matches every two-step aggregate', () => {
    const a = aggregateSteps([
      { tokens: tokens1, timing: timing1 },
      { tokens: tokens2, timing: timing2 }
    ]);
    expect(a.totalTokens.value).toBe(2800);
    expect(a.avgTtftMs.value).toBe(350);
    expect(a.streamMs.value).toBe(2800);
    expect(a.generatedTps.value).toBeCloseTo(250, 10);
    expect(a.visibleTps.value).toBeCloseTo(600 / 2.8, 10);
    expect(a.afterStreamMs.value).toBe(1600);
    expect(a.cacheHitRate.value).toBeCloseTo(500 / 2100, 10);
    expect(a.dataQualityCount).toBe(0);
  });
});

describe('tool timing and percentiles', () => {
  const tools: ToolRecord[] = [
    { name: 'A', createdAt: 3550, ranAt: 3600, completedAt: 4200, status: 'completed', executed: 1, errorType: null },
    { name: 'B', createdAt: 3700, ranAt: 3800, completedAt: 4300, status: 'completed', executed: 1, errorType: null }
  ];

  it('uses nearest-rank p50/p95 and merges overlapping runs', () => {
    expect(nearestRank([10, 20, 30, 40, 100], 50)).toBe(30);
    expect(nearestRank([10, 20, 30, 40, 100], 95)).toBe(100);
    expect(nearestRank([], 50)).toBeNull();
    expect(unionMs([[3600, 4200], [3800, 4300]])).toBe(700);
  });

  it('computes occupied and after-stream residual from the same steps', () => {
    const occupied = stepToolOccupied(tools, 3500, 5000);
    expect(occupied.totalAvailable).toBe(true);
    expect(occupied.residualAvailable).toBe(true);
    expect(occupied.totalUnionMs).toBe(700);
    expect(occupied.afterStreamUnionMs).toBe(700);
    expect(occupied.otherAfterStreamMs).toBe(800);
    const incomplete = stepToolOccupied([...tools, { name: 'C', createdAt: 4000, ranAt: null, completedAt: null, status: 'running', executed: 1, errorType: null }], 3500, 5000);
    expect(incomplete.totalUnionMs).toBe(700); // valid union retained
    expect(incomplete.totalAvailable).toBe(false);
    expect(incomplete.residualAvailable).toBe(false);
    expect(incomplete.otherAfterStreamMs).toBeNull();
  });

  it('reports success, failure and unfinished calls separately', () => {
    const stats = toolBreakdown([
      ...tools,
      { name: 'A', createdAt: 1, ranAt: 2, completedAt: 3, status: 'error', executed: 1, errorType: 'E' },
      { name: 'B', createdAt: 1, ranAt: null, completedAt: null, status: 'running', executed: 0, errorType: null }
    ]);
    const a = stats.find((s) => s.name === 'A')!;
    expect(a.successRate).toBeCloseTo(1 / 2, 10);
    expect(stats.find((s) => s.name === 'B')!.unfinished).toBe(1);
  });
});

describe('turns, retries and cost', () => {
  it('groups assistant steps into user-started turns', () => {
    const turns = groupTurns([
      { sessionId: 's1', userMessageId: 'u1', createdAt: 1000 },
      { sessionId: 's1', userMessageId: 'u2', createdAt: 6000 },
      { sessionId: 's2', userMessageId: 'u1', createdAt: 1000 }
    ], [
      { sessionId: 's1', createdAt: 1500 }, { sessionId: 's1', createdAt: 6500 },
      { sessionId: 's2', createdAt: 1500 }
    ]);
    expect(turns).toHaveLength(3);
    expect(assignTurn('s1', 6500, turns)).toBe('s1:u2');
    expect(assignTurn('s2', 1500, turns)).toBe('s2:u1');
    expect(assignTurn('s1', 500, turns)).toBeNull();
    const leading = groupTurns([{ sessionId: 's1', userMessageId: 'u1', createdAt: 1000 }], [
      { sessionId: 's1', createdAt: 500, completedAt: 700 }
    ]);
    expect(leading).toHaveLength(2);
    expect(leading[0].turnId).toBe('s1:__leading_activity__');
    expect(leading[0].partial).toBe(true);
    expect(leading[0].endedAt).toBe(700);
    const mixed = groupTurns([
      { sessionId: 'root', userMessageId: 'u1', createdAt: 1000 },
      { sessionId: 'child', userMessageId: 'u2', createdAt: 2000 }
    ], [], false, new Set(['root']));
    expect(mixed.find((t) => t.sessionId === 'root')?.partial).toBe(false);
    expect(mixed.find((t) => t.sessionId === 'child')?.partial).toBe(true);
  });

  it('dedupes retries and keeps failure counters separate', () => {
    const retry = (id: string, key: string): RetryRecord => ({
      recordId: id, eventId: id, sessionId: 's1', messageId: key, attempt: 1, scheduledAt: 100,
      errorType: 'rate_limit', errorStatus: 429
    });
    expect(dedupeRetries([retry('e1', 'm1'), retry('e1', 'm1'), retry('e2', 'm1')])).toHaveLength(1);
    const summary = failureSummary([retry('e1', 'm1')], [{
      recordId: 'x', eventId: 'x', sessionId: 's1', kind: 'session.execution.interrupted', at: 1, errorType: null, errorStatus: null
    }], 1, 2, { known: 1, total: 1, complete: true });
    expect(summary.failedSteps).toBe(1);
    expect(summary.failedTools).toBe(2);
    expect(summary.interruptions).toBe(1);
    expect(summary.notice).toContain('Retries are complete only for the period observed live');
    expect(summary.coverage.complete).toBe(false); // history alone never proves event coverage
    const historical: RetryRecord = { ...retry('h1', 'm1'), eventId: null };
    const live: RetryRecord = retry('e1', 'm1'); // same semantic key
    expect(dedupeRetries([historical, live])).toHaveLength(1);
  });

  it('uses the generated-token cohort, not total tokens, for breakdowns', () => {
    const agg = aggregateSteps([
      { tokens: { input: 100, output: 400, reasoning: 100, cacheRead: 0, cacheWrite: 0 }, timing: timing1 },
      { tokens: { input: 100, output: null, reasoning: null, cacheRead: 0, cacheWrite: 0 }, timing: timing2 }
    ]);
    expect(agg.generatedTokens.value).toBe(500);
    expect(agg.generatedTokens.coverage).toMatchObject({ known: 1, total: 2 });
    expect(agg.totalTokens.value).toBe(600); // one fully-known step out of two
    expect(agg.totalTokens.coverage).toMatchObject({ known: 1, total: 2, complete: false });
  });

  it('treats complete empty cohorts as known zero', () => {
    const empty = reconcileCost({
      assistantCostUsd: null, assistantRecords: { known: 0, total: 0 },
      compactionCostUsd: null, compactionRecords: { known: 0, total: 0 },
      sessionCostUsd: null, historyComplete: true, sessionSnapshots: 0,
      knownSessionSnapshots: 0, cumulativeObservedAt: null
    });
    expect(empty.assistantRecordedCost.value).toBe(0);
    expect(empty.assistantRecordedCost.coverage.complete).toBe(true);
    expect(empty.compactionRecordedCost.value).toBe(0);
    expect(empty.unattributedRemainder.value).toBeNull();
  });

  it('uses an effective zero for a complete empty compaction cohort but not for incomplete history', () => {
    const noCompaction = reconcileCost({
      assistantCostUsd: 0.02, assistantRecords: { known: 1, total: 1 },
      compactionCostUsd: null, compactionRecords: { known: 0, total: 0 }, sessionCostUsd: 0.02,
      historyComplete: true, sessionSnapshots: 1, knownSessionSnapshots: 1, cumulativeObservedAt: 5000
    });
    expect(noCompaction.compactionRecordedCost.value).toBe(0);
    expect(noCompaction.compactionRecordedCost.coverage.complete).toBe(true);
    expect(noCompaction.unattributedRemainder.value).toBe(0);
    const incompleteEmpty = reconcileCost({
      assistantCostUsd: null, assistantRecords: { known: 0, total: 0 },
      compactionCostUsd: null, compactionRecords: { known: 0, total: 0 }, sessionCostUsd: null,
      historyComplete: false, sessionSnapshots: 0, knownSessionSnapshots: 0, cumulativeObservedAt: null
    });
    expect(incompleteEmpty.assistantRecordedCost.value).toBeNull();
    expect(incompleteEmpty.compactionRecordedCost.value).toBeNull();
  });

  it('separates accounting sources and shows the unattributed remainder', () => {
    const result = reconcileCost({
      assistantCostUsd: 0.02, assistantRecords: { known: 1, total: 1 },
      compactionCostUsd: 0.005, compactionRecords: { known: 1, total: 1 }, sessionCostUsd: 0.03,
      historyComplete: true, sessionSnapshots: 1, knownSessionSnapshots: 1, cumulativeObservedAt: 5000
    });
    expect(result.unattributedRemainder.value).toBeCloseTo(0.005, 10);
    expect(result.assistantRecordedCost.value).toBe(0.02);
    expect(result.compactionRecordedCost.value).toBe(0.005);
    expect(result.labels.caveat).toContain('not invoice truth');
    expect(reconcileCost({
      assistantCostUsd: 0.02, assistantRecords: { known: 1, total: 1 },
      compactionCostUsd: null, compactionRecords: { known: 0, total: 1 }, sessionCostUsd: 1,
      historyComplete: true, sessionSnapshots: 1, knownSessionSnapshots: 1, cumulativeObservedAt: 5000
    }).discrepancyWarning).toBe(false); // remainder unavailable with incomplete compaction cost
    const missing = reconcileCost({
      assistantCostUsd: null, assistantRecords: { known: 0, total: 2 },
      compactionCostUsd: null, compactionRecords: { known: 0, total: 0 }, sessionCostUsd: 0.03,
      historyComplete: false, sessionSnapshots: 2, knownSessionSnapshots: 1, cumulativeObservedAt: 5000,
      sessionLabel: 'Sum of session recorded totals'
    });
    expect(missing.assistantRecordedCost.value).toBeNull();
    expect(missing.assistantRecordedCost.coverage).toEqual({ known: 0, total: 2, complete: false });
    expect(missing.unattributedRemainder.value).toBeNull();
    expect(missing.labels.session).toBe('Sum of session recorded totals');
  });
});

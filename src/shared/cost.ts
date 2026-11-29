import type { Measure, ReconciliationDTO } from './contracts';

export type CostRecordInput = { known: number; total: number };
export type CostInput = {
  assistantCostUsd: number | null;
  assistantRecords: CostRecordInput;
  compactionCostUsd: number | null;
  compactionRecords: CostRecordInput;
  sessionCostUsd: number | null;
  sessionSnapshots: number;
  knownSessionSnapshots: number;
  historyComplete: boolean;
  cumulativeObservedAt: number | null;
  sessionLabel?: 'Session recorded total' | 'Sum of session recorded totals';
};

const caveat = 'Recorded by OpenCode; provider-reported or catalog estimate; not invoice truth.';

/** Recorded cost is never invoice truth. Missing cost is never treated as zero. */
export function reconcileCost(input: CostInput): ReconciliationDTO {
  // An empty cohort is complete when all zero of its records are known.
  const assistantComplete = input.assistantRecords.known === input.assistantRecords.total && input.historyComplete;
  const compactionComplete = input.compactionRecords.known === input.compactionRecords.total && input.historyComplete;
  const sessionComplete = input.sessionSnapshots > 0
    && input.knownSessionSnapshots === input.sessionSnapshots && input.historyComplete;
  // Derive effective values first: an empty cohort is a known zero only when its
  // history is complete; otherwise the value stays unknown (null).
  const effectiveAssistant = input.assistantCostUsd !== null ? input.assistantCostUsd
    : (input.assistantRecords.total === 0 && input.historyComplete ? 0 : null);
  const effectiveCompaction = input.compactionCostUsd !== null ? input.compactionCostUsd
    : (input.compactionRecords.total === 0 && input.historyComplete ? 0 : null);
  // Remainder requires comparable indexed costs on both sides.
  const remainderAvailable = effectiveAssistant !== null
    && effectiveCompaction !== null && assistantComplete && compactionComplete && sessionComplete;
  const remainder = remainderAvailable
    ? input.sessionCostUsd! - (effectiveAssistant + effectiveCompaction) : null;
  const discrepancy = remainder !== null
    && Math.abs(remainder) > Math.max(0.01, Math.abs(input.sessionCostUsd!) * 0.01);

  const assistant: Measure<number> = {
    value: effectiveAssistant,
    coverage: { known: input.assistantRecords.known, total: input.assistantRecords.total, complete: assistantComplete }
  };
  const compaction: Measure<number> = {
    value: effectiveCompaction,
    coverage: { known: input.compactionRecords.known, total: input.compactionRecords.total, complete: compactionComplete }
  };
  const session: Measure<number> = {
    value: input.sessionCostUsd,
    coverage: { known: input.knownSessionSnapshots, total: input.sessionSnapshots, complete: sessionComplete }
  };
  return {
    assistantRecordedCost: assistant,
    compactionRecordedCost: compaction,
    sessionRecordedCost: session,
    unattributedRemainder: {
      value: remainder,
      coverage: { known: remainder !== null ? 1 : 0, total: 1, complete: remainder !== null }
    },
    discrepancyWarning: discrepancy,
    provenance: {
      assistant: { costSource: 'assistant_message', costKind: 'reported_or_estimated' },
      compaction: { costSource: 'compaction_message', costKind: 'reported_or_estimated' },
      session: { costSource: 'session_cumulative', costKind: 'reported_or_estimated', observedAt: input.cumulativeObservedAt }
    },
    labels: {
      assistant: 'Assistant recorded cost',
      compaction: 'Compaction recorded cost',
      session: input.sessionLabel ?? 'Session recorded total',
      remainder: 'Unattributed cumulative remainder',
      caveat
    }
  };
}

import type { Coverage, FailureSummary } from './contracts';

export type RetryRecord = {
  recordId: string;
  eventId: string | null;
  sessionId: string;
  messageId: string | null;
  attempt: number | null;
  scheduledAt: number | null;
  errorType: string | null;
  errorStatus: number | null;
};

export type ExecutionEvent = {
  recordId: string;
  eventId: string | null;
  sessionId: string;
  kind: string;
  at: number | null;
  errorType: string | null;
  errorStatus: number | null;
};

export function retryKey(record: Pick<RetryRecord, 'sessionId' | 'messageId' | 'attempt' | 'scheduledAt'>): string {
  return `${record.sessionId}:${record.messageId ?? ''}:${record.attempt ?? ''}:${record.scheduledAt ?? ''}`;
}

/** Live event IDs and semantic keys both dedupe retries; historical retry objects may be incomplete. */
export function dedupeRetries(records: RetryRecord[]): RetryRecord[] {
  const seenEvents = new Set<string>();
  const seenKeys = new Set<string>();
  const result: RetryRecord[] = [];
  for (const record of records) {
    if (record.eventId && seenEvents.has(record.eventId)) continue;
    const key = retryKey(record);
    if (seenKeys.has(key)) continue;
    if (record.eventId) seenEvents.add(record.eventId);
    seenKeys.add(key);
    result.push(record);
  }
  return result;
}

export function failureSummary(
  retries: RetryRecord[],
  executions: ExecutionEvent[],
  failedSteps: number,
  failedTools: number,
  coverage: Coverage,
  coverageProven = false,
  completedSteps = 0,
  interruptedSteps = 0
): FailureSummary {
  const effectiveCoverage: Coverage = coverageProven
    ? coverage : { ...coverage, complete: false };
  return {
    retries: dedupeRetries(retries).length,
    failedSteps,
    failedExecutions: executions.filter((event) => event.kind === 'session.execution.failed').length,
    failedTools,
    interruptions: executions.filter((event) => event.kind === 'session.execution.interrupted').length,
    interruptedSteps,
    failureRateDenominator: completedSteps + failedSteps, // interruptions excluded
    coverage: effectiveCoverage,
    notice: 'Retries are complete only for the period observed live. Earlier retries may be missing.'
  };
}

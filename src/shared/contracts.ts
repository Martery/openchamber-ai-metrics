export type Coverage = { known: number; total: number; complete: boolean };
export type Measure<T> = { value: T | null; coverage: Coverage };

export type ErrorShape = { code: string; message: string; retryable: boolean };
export type Envelope<T> = { ok: true; data: T } | { ok: false; error: ErrorShape };
export type Scope = 'own' | 'tree';

export type Page<T> = { items: T[]; nextCursor: string | null; overflowCount: number };

export type HistoryCoverage = {
  mode: 'recent' | 'full' | null;
  archivedIncluded: boolean;
  discoveredSessions: number;
  completeSessions: number;
  indexedSessions: number;
  complete: boolean;
};

export type BackfillTrigger = 'panel-open' | 'manual';

export type BackfillRequest = {
  scope: Scope;
  mode: 'recent' | 'full';
  trigger?: BackfillTrigger;
};

export type SessionListItem = {
  sessionId: string;
  parentId: string | null;
  projectId: string | null;
  activityAt: number | null;
  indexedSteps: number | null;
  historyComplete: boolean | null;
  archived: boolean | null;
  deleted: boolean | null;
  isCurrent: boolean;
};

export type TreeRowDTO = {
  sessionId: string;
  parentId: string | null;
  depth: number;
  marker: 'none' | 'orphan' | 'cycle';
  archived: boolean;
  deleted: boolean;
  indexedSteps: number;
  treeIndexedSteps: number;
  historyComplete: boolean;
  interruptedSteps: number;
  status: StepOutcome;
  agent: string | null;
  state: 'active' | 'failed' | 'interrupted' | 'idle';
};

export type JobDTO = {
  jobId: string;
  sessionId: string;
  scope: Scope;
  mode: 'recent' | 'full';
  trigger: BackfillTrigger;
  state: 'queued' | 'running' | 'paused' | 'completed' | 'failed';
  currentSession: string | null;
  pagesCommitted: number;
  sessionsTotal: number;
  sessionsCompleted: number;
  errorClass: string | null;
  startedAt: number;
  finishedAt: number | null;
  updatedAt: number;
};

export type SettingsDTO = {
  retentionDays: number | 'forever';
  includeArchived: boolean;
  backfillLimit: number;
};

export type StepRowDTO = {
  sessionId: string;
  messageId: string;
  createdAt: number | null;
  turnId: string | null;
  agent: string | null;
  model: string | null;
  ttftMs: number | null;
  generatedTps: number | null;
  visibleTps: number | null;
  streamMs: number | null;
  afterStreamMs: number | null;
  promptTokens: number | null;
  generatedTokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheHitRate: number | null;
  costUsd: number | null;
  costSource: StepMetrics['costSource'];
  costKind: StepMetrics['costKind'];
  dataQualityCount: number;
  status: string;
  outcome: StepOutcome;
  eventStatus: string | null;
  partial: boolean;
  coverage: Coverage;
};

export type HostTokens = {
  prompt?: number | null;
  output?: number | null;
  reasoning?: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
  cacheHitPercent?: number | null;
};

export type ToolBreakdown = {
  name: string;
  calls: number;
  executed: number;
  completed: number;
  failed: number;
  unfinished: number;
  successRate: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  cumulativeRunMs: number;
};

export type GroupBreakdown = {
  id: string;
  label: string;
  steps: number;
  generatedTokens: number | null;
  totalTokens: number | null;
  recordedCostUsd: number | null;
  avgTtftMs: number | null;
  generatedTps: number | null;
  share: number | null;
  coverage: { metric: Coverage; cost: Coverage };
  partial: boolean;
};

export type FailureSummary = {
  retries: number;
  failedSteps: number;
  failedExecutions: number;
  failedTools: number;
  interruptions: number;
  /** Step rows explicitly marked interrupted (distinct from execution interruptions). */
  interruptedSteps: number;
  /** completed + failed only: interruptions are reported separately, not a failure. */
  failureRateDenominator: number;
  coverage: Coverage;
  notice: string;
};

export type ReconciliationDTO = {
  assistantRecordedCost: Measure<number>;
  compactionRecordedCost: Measure<number>;
  sessionRecordedCost: Measure<number>;
  unattributedRemainder: Measure<number>;
  discrepancyWarning: boolean;
  provenance: {
    assistant: { costSource: string; costKind: string };
    compaction: { costSource: string; costKind: string };
    session: { costSource: string; costKind: string; observedAt: number | null };
  };
  labels: {
    assistant: string;
    compaction: string;
    session: string;
    remainder: string;
    caveat: string;
  };
};

export type TokenFields = {
  input: number | null;
  output: number | null;
  reasoning: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
};

export type StepTiming = {
  created: number | null;
  firstToken: number | null;
  streamed: number | null;
  completed: number | null;
};

export type StepMetrics = {
  messageId: string;
  sessionId: string;
  turnId: string | null;
  agent: string | null;
  providerId: string | null;
  modelId: string | null;
  modelVariant: string | null;
  timing: StepTiming;
  tokens: TokenFields;
  costUsd: number | null;
  costSource: 'assistant_message' | 'session_cumulative' | 'compaction_message' | null;
  costKind: 'reported_or_estimated' | null;
  finish: string | null;
  errorType: string | null;
  errorStatus: number | null;
  retryAttempt?: number | null;
  retryAt?: number | null;
  /** Allowlisted fields carried from the coarse final event when the message is unreadable. */
  eventType?: string | null;
  eventTokens?: Partial<TokenFields> | null;
  eventCostUsd?: number | null;
  eventStatus?: string | null;
  outcome?: StepOutcome;
  /** Explicit provenance: event-derived partial rows are the only upgradeable rows. */
  persistence?: 'partial' | 'authoritative';
  /** Allowlisted event timestamp (never fabricated from the clock). */
  eventAt?: number | null;
  fieldHash: string;
};

export type StepOutcome = 'completed' | 'failed' | 'interrupted' | 'timing_unavailable';

export type StepRates = {
  ttftMs: number | null;
  streamMs: number | null;
  afterStreamMs: number | null;
  generatedTps: number | null;
  visibleTps: number | null;
  dataQualityCount: number;
};

export type StepTokensView = {
  promptTokens: number | null;
  generatedTokens: number | null;
  totalTokens: number | null;
  cacheHitRate: number | null;
};

export type LatestStepDTO = {
  messageId: string;
  createdAt: number | null;
  agent: string | null;
  model: string | null;
  ttftMs: number | null;
  generatedTps: number | null;
  streamMs: number | null;
  afterStreamMs: number | null;
  costUsd: number | null;
  costSource: StepMetrics['costSource'];
  costKind: StepMetrics['costKind'];
  status: StepOutcome;
  outcome: StepOutcome;
  eventStatus: string | null;
  partial: boolean;
  promptTokens: number | null;
  generatedTokens: number | null;
  cacheHitRate: number | null;
  dataQualityCount: number;
  coverage: Coverage;
};

export type TokenComposition = {
  input: Measure<number>;
  output: Measure<number>;
  reasoning: Measure<number>;
  cacheRead: Measure<number>;
  cacheWrite: Measure<number>;
  cacheHitRate: Measure<number>;
};

/** Structured only: no command text, file paths, transcript or raw error body. */
export type FailureEventDTO = {
  at: number | null;
  kind: 'retry' | 'execution_failed' | 'execution_interrupted' | 'step_failed' | 'tool_failed';
  sessionId: string;
  agent: string | null;
  model: string | null;
  attempt: number | null;
  errorType: string | null;
  errorStatus: number | null;
};

export type SummaryDTO = {
  sessionId: string;
  scope: Scope;
  scopeSessionIds: string[];
  historyCoverage: HistoryCoverage;
  aggregateVersion: number;
  captureState: string;
  localReady: boolean;
  sourceGeneration: number;
  sourceChanged: boolean;
  totalTokens: Measure<number>;
  tokenComposition: TokenComposition;
  sessionRecordedCost: Measure<number>;
  costLabel: 'Session recorded total' | 'Sum of session recorded totals' | 'Indexed recorded cost' | 'Recorded cost unavailable';
  costSource: 'session_cumulative' | 'indexed_recorded' | null;
  costKind: 'reported_or_estimated' | null;
  observedAt: number | null;
  avgTtftMs: Measure<number>;
  generatedTps: Measure<number>;
  streamMs: Measure<number>;
  afterStreamMs: Measure<number>;
  dataQualityCount: number;
  latestSteps: LatestStepDTO[];
  indexedSteps: number;
  historyComplete: boolean;
  toolOccupiedMs: Measure<number>;
  otherAfterStreamMs: Measure<number>;
  reconciliation: ReconciliationDTO;
  failures: FailureSummary;
  failureEvents: FailureEventDTO[];
  backfillJob: JobDTO | null;
};

export type StatusDTO = {
  localReady: boolean;
  captureState: string;
  localBindMs: number | null;
  storageReadyMs: number | null;
  sourceGeneration: number;
  sourceChanged: boolean;
  queueDepth: number;
  lastEventAt: number | null;
  lastResyncAt: number | null;
  eventGapCount: number;
  resyncSessions: string[];
  watchLeases: string[];
  captureMode: string;
  permissionRequired?: boolean;
  streamReady: boolean;
  resyncComplete: boolean;
  currentSessionId: string | null;
  backfillJobs: JobDTO[];
  backfillJobsOverflowCount: number;
  capabilities: string[];
};

export type ServiceHint = { sessionId: string; aggregateVersion: number };

export function ok<T>(data: T): Envelope<T> {
  return { ok: true, data };
}

export function fail(code: string, message: string, retryable = false): Envelope<never> {
  return { ok: false, error: { code, message, retryable } };
}

import { hashFields, type BackfillExtras, type SessionSnapshot, type ToolRow } from './store';
import { normalizeSession, type NormalizedMessage, type NormalizedSession } from './schemas';
import type { StepMetrics } from '../shared/contracts';

export function extractStep(message: NormalizedMessage, sessionId: string): StepMetrics | null {
  if (message.role !== 'assistant') return null;
  const failed = message.errorType !== null || /error|failed/i.test(message.finish ?? '');
  const fields = {
    sessionId, messageId: message.id, timing: message.timing, tokens: message.tokens,
    cost: message.cost, agent: message.agent, model: message.model, finish: message.finish,
    error: message.errorType, errorStatus: message.errorStatus,
    retry: message.retryAttempt, retryAt: message.retryAt
  };
  return {
    messageId: message.id,
    sessionId,
    turnId: null, // Stage 1 does not backfill turn boundaries
    agent: message.agent ?? 'Unknown',
    providerId: message.model?.providerID ?? null,
    modelId: message.model?.id ?? null,
    modelVariant: message.model?.variant ?? null,
    timing: message.timing,
    tokens: message.tokens,
    costUsd: message.cost,
    costSource: message.cost !== null ? 'assistant_message' : null,
    costKind: message.cost !== null ? 'reported_or_estimated' : null,
    finish: message.finish,
    errorType: failed ? (message.errorType ?? 'assistant_step_failed') : null,
    errorStatus: message.errorStatus,
    retryAttempt: message.retryAttempt,
    retryAt: message.retryAt,
    fieldHash: hashFields(fields)
  };
}

export function extractTools(message: NormalizedMessage, sessionId: string): ToolRow[] {
  return message.parts.filter((part) => part.type === 'tool' && part.id).map((part) => ({
    messageId: message.id,
    toolId: part.id!,
    name: part.name,
    createdAt: part.time.created,
    ranAt: part.time.ran,
    completedAt: part.time.completed,
    status: part.status,
    executed: part.executed,
    errorType: part.errorType,
    errorStatus: part.errorStatus
  }));
}

function isNormalizedSession(value: unknown): value is NormalizedSession {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  const tokens = candidate.tokens as Record<string, unknown> | undefined;
  return typeof candidate.id === 'string' && ('costUsd' in candidate || (!!tokens && 'cacheRead' in tokens));
}

export function extractMessageExtras(message: NormalizedMessage, sessionId: string): BackfillExtras {
  const extras: BackfillExtras = {};
  if (message.role === 'user' && message.timing.created !== null) {
    extras.users = [{ id: message.id, createdAt: message.timing.created }];
  }
  if (message.role === 'compaction') {
    extras.compactions = [{
      messageId: message.id,
      observedAt: message.timing.completed ?? message.timing.created,
      tokens: message.tokens,
      cost: message.cost
    }];
  }
  if (message.retryAttempt !== null) {
    extras.retries = [{
      recordId: `retry:${message.id}:${message.retryAttempt}`,
      eventId: null,
      messageId: message.id,
      attempt: message.retryAttempt,
      scheduledAt: message.retryAt,
      errorType: message.errorType,
      errorStatus: message.errorStatus
    }];
  }
  return extras;
}

export function sessionSnapshot(info: unknown): SessionSnapshot | null {
  const normalized: NormalizedSession | null = isNormalizedSession(info) ? info : normalizeSession(info);
  if (!normalized) return null;
  return {
    sessionId: normalized.id,
    parentId: normalized.parentId,
    projectId: normalized.projectId,
    createdAt: normalized.createdAt,
    activityAt: null, // only real user/assistant/execution activity updates this in the service
    archived: normalized.archived,
    deleted: 0,
    historyState: 'recent',
    indexedCount: 0,
    oldestIndexedAt: null,
    newestIndexedAt: null,
    liveCaptureStart: null,
    costUsd: normalized.costUsd,
    input: normalized.tokens.input,
    output: normalized.tokens.output,
    reasoning: normalized.tokens.reasoning,
    cacheRead: normalized.tokens.cacheRead,
    cacheWrite: normalized.tokens.cacheWrite,
    observedAt: normalized.observedAt,
    metadataObservedAt: normalized.metadataObservedAt
  };
}

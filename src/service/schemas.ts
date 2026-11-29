import type { StepTiming, TokenFields } from '../shared/contracts';

export type ModelRef = { id: string; providerID: string; variant?: string };
export type NormalizedPart = {
  type: string;
  id: string | null;
  name: string | null;
  time: { created: number | null; ran: number | null; completed: number | null };
  status: string | null;
  executed: number;
  errorType: string | null;
  errorStatus: number | null;
};
export type NormalizedMessage = {
  id: string;
  role: string | null;
  agent: string | null;
  model: ModelRef | null;
  cost: number | null;
  tokens: TokenFields;
  timing: StepTiming;
  finish: string | null;
  errorType: string | null;
  errorStatus: number | null;
  retryAttempt: number | null;
  retryAt: number | null;
  parts: NormalizedPart[];
};
export type NormalizedSession = {
  id: string;
  parentId: string | null;
  projectId: string | null;
  createdAt: number | null;
  activityAt: number | null;
  archived: number;
  costUsd: number | null;
  tokens: { input: number | null; output: number | null; reasoning: number | null; cacheRead: number | null; cacheWrite: number | null };
  observedAt: number | null;
  metadataObservedAt: number | null;
};
export type NormalizedEvent = {
  type: string;
  eventId: string | null;
  sessionId: string | null;
  assistantMessageId: string | null;
  attempt: number | null;
  at: number | null;
  errorType: string | null;
  errorStatus: number | null;
  /** Allowlisted numeric/identifier fields only; no event content. */
  tokens: TokenFields | null;
  costUsd: number | null;
  status: string | null;
};

const obj = (value: unknown): Record<string, any> => (value && typeof value === 'object' ? value as Record<string, any> : {});
const intOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const strOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

export function normalizeModelRef(value: unknown): ModelRef | null {
  const m = obj(value);
  if (typeof m.id !== 'string' || typeof m.providerID !== 'string') return null;
  const ref: ModelRef = { id: m.id, providerID: m.providerID };
  if (typeof m.variant === 'string') ref.variant = m.variant;
  return ref;
}

function normalizeTokens(value: unknown): TokenFields {
  const t = obj(value);
  const cache = obj(t.cache);
  return {
    input: intOrNull(t.input), output: intOrNull(t.output), reasoning: intOrNull(t.reasoning),
    cacheRead: intOrNull(cache.read), cacheWrite: intOrNull(cache.write)
  };
}

function normalizeTiming(value: unknown): StepTiming {
  const t = obj(value);
  return {
    created: intOrNull(t.created), firstToken: intOrNull(t.firstToken),
    streamed: intOrNull(t.streamed), completed: intOrNull(t.completed)
  };
}

function normalizeParts(value: unknown): NormalizedPart[] {
  if (!Array.isArray(value)) return [];
  const parts: NormalizedPart[] = [];
  const emptyTime = { created: null, ran: null, completed: null };
  for (const part of value) {
    if (!part || typeof part !== 'object') continue;
    const p = obj(part);
    const type = strOrNull(p.type) ?? 'unknown';
    const id = strOrNull(p.id);
    // Only tool parts carry allowlisted metrics. Text/reasoning parts are never
    // inspected for content; they keep a lightweight placeholder for shape.
    if (type !== 'tool' || !id) {
      parts.push({ type, id: null, name: null, time: emptyTime, status: null,
        executed: 0, errorType: null, errorStatus: null });
      continue;
    }
    const time = obj(p.time);
    const state = obj(p.state);
    const error = obj(p.error);
    parts.push({
      type, id, name: strOrNull(p.name),
      time: {
        created: intOrNull(time.created), ran: intOrNull(time.ran), completed: intOrNull(time.completed)
      },
      status: strOrNull(state.status),
      executed: p.executed === true ? 1 : 0,
      errorType: strOrNull(error.type),
      errorStatus: intOrNull(error.status) ?? intOrNull(state.status)
    });
  }
  return parts;
}

export function normalizeMessage(value: unknown): NormalizedMessage | null {
  const wrapper = obj(value);
  const info = wrapper.info ? obj(wrapper.info) : wrapper;
  const id = strOrNull(info.id);
  if (!id) return null;
  const error = obj(info.error);
  const retry = obj(info.retry);
  return {
    id,
    role: strOrNull(info.role) ?? strOrNull(info.type),
    agent: strOrNull(info.agent),
    model: normalizeModelRef(info.model),
    cost: intOrNull(info.cost),
    tokens: normalizeTokens(info.tokens),
    timing: normalizeTiming(info.time),
    finish: strOrNull(info.finish),
    errorType: strOrNull(error.type),
    errorStatus: intOrNull(error.status) ?? intOrNull(info.errorStatus),
    retryAttempt: intOrNull(retry.attempt),
    retryAt: intOrNull(retry.time) ?? intOrNull(retry.at),
    parts: normalizeParts(wrapper.parts ?? info.content ?? wrapper.content)
  };
}

export function normalizeSession(value: unknown): NormalizedSession | null {
  const wrapper = obj(value);
  const s = wrapper.info ? obj(wrapper.info) : wrapper;
  const id = strOrNull(s.id);
  if (!id) return null;
  const tokens = normalizeTokens(s.tokens);
  return {
    id,
    parentId: strOrNull(s.parentID),
    projectId: strOrNull(s.projectID),
    createdAt: intOrNull(obj(s.time).created),
    // Activity is derived only from allowlisted lifecycle events; never from
    // time.updated (which may be a metadata refresh).
    activityAt: null,
    // Floor dialect: archived:boolean. 2.8 dialect: time.archived finite
    // timestamp (including 0). time.updated is never archive/activity time.
    archived: (s.archived === true || intOrNull(obj(s.time).archived) !== null) ? 1 : 0,
    costUsd: intOrNull(s.cost),
    tokens,
    // A missing time.updated is unknown, not "now"; never fabricate timestamps.
    observedAt: intOrNull(obj(s.time).updated),
    metadataObservedAt: intOrNull(obj(s.time).updated)
  };
}

export function normalizeEvent(value: unknown): NormalizedEvent | null {
  const e = obj(value);
  const type = strOrNull(e.type) ?? strOrNull(e.event);
  if (!type) return null;
  const properties = obj(e.properties);
  const error = obj(e.error);
  return {
    type,
    eventId: strOrNull(e.id) ?? strOrNull(e.eventID) ?? strOrNull(properties.id),
    sessionId: strOrNull(e.sessionID) ?? strOrNull(properties.sessionID),
    assistantMessageId: strOrNull(e.assistantMessageID) ?? strOrNull(properties.assistantMessageID),
    attempt: intOrNull(e.attempt) ?? intOrNull(properties.attempt),
    // An absent event timestamp stays unknown; dedupe uses key fields, never
    // a fabricated clock that would leak into activity or DTOs.
    at: intOrNull(e.time) ?? intOrNull(properties.time),
    errorType: strOrNull(error.type) ?? strOrNull(e.errorType),
    errorStatus: intOrNull(error.status) ?? intOrNull(e.status),
    tokens: (() => {
      const raw = e.tokens ?? properties.tokens;
      return raw ? normalizeTokens(raw) : null;
    })(),
    costUsd: intOrNull(e.cost) ?? intOrNull(properties.cost),
    status: strOrNull(e.status) ?? strOrNull(properties.status) ?? strOrNull(e.finish)
  };
}

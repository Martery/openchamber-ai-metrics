import { OpenCodeError, TRANSPORT_ERRORS } from './opencode';

/** Explicit plain-object check: class instances, Date, Map and arrays are rejected. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const invalid = (): never => { throw new OpenCodeError(TRANSPORT_ERRORS.INVALID_RESPONSE); };

const nonEmptyId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

/** Wrapped 2.8 `{ data: Session.Info }` or bare 2.7.3 `Session.Info`. */
export function decodeSessionDetail(payload: unknown, expectedSessionId: string): Record<string, unknown> {
  if (!isPlainObject(payload)) return invalid();
  if (Object.prototype.hasOwnProperty.call(payload, 'data')) {
    const data = payload.data;
    if (!isPlainObject(data) || !nonEmptyId(data.id) || data.id !== expectedSessionId) return invalid();
    return data;
  }
  if (!nonEmptyId(payload.id) || payload.id !== expectedSessionId) return invalid();
  return payload;
}

/** Paged `{ data: Info[], cursor: { next, previous? } }` envelope. */
export function decodeSessionPage(payload: unknown): { items: Record<string, unknown>[]; nextCursor: string | null } {
  if (!isPlainObject(payload) || !Array.isArray(payload.data) || !isPlainObject(payload.cursor)) return invalid();
  const next = payload.cursor.next;
  const previous = payload.cursor.previous;
  if (!(next === null || typeof next === 'string')) return invalid();
  if (previous !== undefined && !(previous === null || typeof previous === 'string')) return invalid();
  for (const item of payload.data) {
    if (!isPlainObject(item) || !nonEmptyId(item.id)) return invalid();
  }
  return { items: payload.data, nextCursor: next };
}

/**
 * Final-message detail: only `{ data: Message.Info }` (top-level `id` inside
 * `data`) or bare `Message.Info` with a top-level `id`. `info.id` is valid
 * only for message-list rows (decodeMessagePage), never for a detail read.
 */
export function decodeMessageDetail(payload: unknown, expectedMessageId: string): Record<string, unknown> {
  if (!isPlainObject(payload)) return invalid();
  if (Object.prototype.hasOwnProperty.call(payload, 'data')) {
    const data = payload.data;
    if (!isPlainObject(data) || !nonEmptyId(data.id) || data.id !== expectedMessageId) return invalid();
    return data;
  }
  if (!nonEmptyId(payload.id) || payload.id !== expectedMessageId) return invalid();
  return payload;
}

/** Message-list envelope retained as-is; rows accept `id` or floor `info.id`. */
export function decodeMessagePage(payload: unknown): { data: unknown[]; cursor: { next: string | null; previous?: string | null } } {
  if (!isPlainObject(payload) || !Array.isArray(payload.data) || !isPlainObject(payload.cursor)) return invalid();
  const next = payload.cursor.next;
  const previous = payload.cursor.previous;
  if (!(next === null || typeof next === 'string')) return invalid();
  if (previous !== undefined && !(previous === null || typeof previous === 'string')) return invalid();
  for (const row of payload.data) {
    if (!isPlainObject(row)) return invalid();
    const info = Object.prototype.hasOwnProperty.call(row, 'info') ? row.info : undefined;
    const id = info !== undefined ? (isPlainObject(info) ? info.id : undefined) : row.id;
    if (!nonEmptyId(id)) return invalid();
  }
  return { data: payload.data, cursor: { next, ...(previous !== undefined ? { previous } : {}) } };
}

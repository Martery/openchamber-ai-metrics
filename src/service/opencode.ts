import { isLoopback } from './env';

export const MAX_TRANSFER_BYTES = 8_000_000;
export const INACTIVITY_MS = 20_000;

const ALLOWED = [
  /^\/api\/session$/,
  /^\/api\/session\/active$/,
  /^\/api\/session\/[^/]+$/,
  /^\/api\/session\/[^/]+\/message$/,
  /^\/api\/session\/[^/]+\/message\/[^/]+$/,
  /^\/api\/project$/
];

/** Distinct, extension-owned transport outcomes. Upstream bodies are never surfaced. */
export const TRANSPORT_ERRORS = {
  PERMISSION: 'PERMISSION_REQUIRED',
  CAP_413: 'CAP_EXCEEDED',
  TRANSFER_CAP: 'TRANSFER_CAP_EXCEEDED',
  JSON_INACTIVITY: 'JSON_INACTIVITY',
  SSE_HEADER_INACTIVITY: 'SSE_HEADER_INACTIVITY',
  SSE_INACTIVITY: 'SSE_INACTIVITY',
  ABORT: 'ABORTED',
  REDIRECT: 'REDIRECT_REFUSED',
  NETWORK: 'NETWORK_ERROR',
  INVALID_RESPONSE: 'INVALID_RESPONSE'
} as const;

/** Classify by error name/cause/type first; message text is only a TypeError fallback. */
export function classifyTransportError(error: unknown): string | null {
  const e = error as { name?: string; code?: string; message?: string; cause?: { code?: string; message?: string } } | null;
  if (e?.name === 'AbortError' || e?.code === 'ABORT_ERR' || e?.cause?.code === 'ABORT_ERR') {
    return TRANSPORT_ERRORS.ABORT;
  }
  const code = e?.cause?.code ?? e?.code ?? '';
  const causeText = `${e?.cause?.message ?? ''} ${e?.message ?? ''}`;
  if (['ERR_TOO_MANY_REDIRECTS', 'ERR_REDIRECT', 'ERR_UNSAFE_REDIRECT', 'UND_ERR_REDIRECT'].includes(code)
    || /redirect/i.test(causeText)) {
    return TRANSPORT_ERRORS.REDIRECT;
  }
  if (error instanceof TypeError) return TRANSPORT_ERRORS.NETWORK;
  return null;
}

export class OpenCodeError extends Error {
  constructor(public code: string, public status: number | null = null) {
    super(code);
  }
}

/** Only these compact classes may be persisted or rendered. */
export const ERROR_CLASS_ALLOWLIST = [
  'PERMISSION_REQUIRED', 'NOT_FOUND', 'PARENT_UNAVAILABLE', 'PARENT_CYCLE', 'DEPTH_LIMIT',
  'CURSOR_CYCLE', 'CAP_EXCEEDED', 'TRANSFER_CAP_EXCEEDED', 'SOURCE_UNAVAILABLE',
  'RATE_LIMITED', 'NETWORK_ERROR', 'REDIRECT_REFUSED', 'JSON_INACTIVITY', 'INVALID_RESPONSE',
  'ABORTED', 'STALE_BATCH', 'SOURCE_ROTATED', 'SUPERSEDED_BY_FULL', 'BACKFILL_FAILED'
] as const;

/** Normalize any legacy/raw error code to the allowlist; never retain raw text. */
export function normalizeErrorClass(code: unknown): string | null {
  if (code === null || code === undefined) return null;
  const value = typeof code === 'string' ? code : '';
  if (value === '') return null;
  if (value === 'EMPTY_RESPONSE') return TRANSPORT_ERRORS.INVALID_RESPONSE;
  if (value === 'REQUEST_FAILED') return 'SOURCE_UNAVAILABLE';
  if (value === 'SSE_HEADER_INACTIVITY' || value === 'SSE_INACTIVITY') return TRANSPORT_ERRORS.JSON_INACTIVITY;
  return (ERROR_CLASS_ALLOWLIST as readonly string[]).includes(value) ? value : 'BACKFILL_FAILED';
}

async function withSemaphore<T>(slots: { active: number; waiters: Array<() => void> }, task: () => Promise<T>): Promise<T> {
  const acquire = async (): Promise<void> => {
    if (slots.active < 2) { slots.active += 1; return; }
    await new Promise<void>((resolve) => slots.waiters.push(resolve));
    slots.active += 1;
  };
  await acquire();
  try { return await task(); }
  finally {
    slots.active -= 1;
    const next = slots.waiters.shift();
    if (next) next();
  }
}

export class OpenCodeClient {
  private slots = { active: 0, waiters: [] as Array<() => void> };
  private readonly inactivityMs: number;
  private readonly maxTransferBytes: number;

  constructor(
    public readonly baseUrl: string,
    public readonly token: string,
    options: { inactivityMs?: number; maxTransferBytes?: number } = {}
  ) {
    if (!isLoopback(baseUrl)) throw new OpenCodeError('NON_LOOPBACK_UPSTREAM');
    this.inactivityMs = options.inactivityMs ?? INACTIVITY_MS;
    this.maxTransferBytes = options.maxTransferBytes ?? MAX_TRANSFER_BYTES;
  }

  /** Hold one of the two global upstream read slots (used by the long-lived SSE stream). */
  async acquireSlot(): Promise<() => void> {
    if (this.slots.active >= 2) {
      await new Promise<void>((resolve) => this.slots.waiters.push(resolve));
    } else {
      this.slots.active += 1;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.slots.active -= 1;
      const next = this.slots.waiters.shift();
      if (next) next();
    };
  }

  get<T>(pathWithQuery: string, signal?: AbortSignal): Promise<T> {
    const pathname = new URL(pathWithQuery, this.baseUrl).pathname;
    if (!ALLOWED.some((re) => re.test(pathname))) {
      return Promise.reject(new OpenCodeError('ROUTE_NOT_ALLOWED'));
    }
    return withSemaphore(this.slots, () => this.fetchJson<T>(pathWithQuery, signal));
  }

  private async fetchJson<T>(pathWithQuery: string, externalSignal?: AbortSignal): Promise<T> {
    const url = new URL(pathWithQuery, this.baseUrl.replace(/\/+$/, '') + '/');
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      throw new OpenCodeError('NON_LOOPBACK_UPSTREAM');
    }
    const controller = new AbortController();
    if (externalSignal) {
      if (externalSignal.aborted) throw new OpenCodeError('ABORTED');
      externalSignal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    let headerIdle = false;
    const headerTimer = setTimeout(() => { headerIdle = true; controller.abort(); }, this.inactivityMs);
    let response: Response;
    try {
      response = await fetch(url.href, {
        headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' },
        redirect: 'error',
        signal: controller.signal
      });
    } catch (error) {
      if (externalSignal?.aborted) throw new OpenCodeError(TRANSPORT_ERRORS.ABORT);
      if (headerIdle) throw new OpenCodeError(TRANSPORT_ERRORS.JSON_INACTIVITY);
      const classified = classifyTransportError(error);
      if (classified) throw new OpenCodeError(classified);
      throw error;
    } finally {
      clearTimeout(headerTimer);
    }
    if (response.status === 401 || response.status === 403) throw new OpenCodeError('PERMISSION_REQUIRED', response.status);
    if (response.status === 413) throw new OpenCodeError(TRANSPORT_ERRORS.CAP_413, 413);
    if (response.status === 404) throw new OpenCodeError('NOT_FOUND', 404);
    if (response.status === 429) throw new OpenCodeError('RATE_LIMITED', 429);
    if (response.status >= 500) throw new OpenCodeError('SOURCE_UNAVAILABLE', response.status);
    if (!response.ok) throw new OpenCodeError('REQUEST_FAILED', response.status);

    let bytes = 0;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const resetIdle = (reject: (error: Error) => void): void => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => reject(new OpenCodeError(TRANSPORT_ERRORS.JSON_INACTIVITY)), this.inactivityMs);
    };
    try {
      reader = response.body?.getReader();
      if (!reader) throw new OpenCodeError('EMPTY_RESPONSE');
      const text = await new Promise<string>((resolve, reject) => {
        resetIdle(reject);
        (async () => {
          // Incremental decode: no chunk array and no Buffer.from/concat copy.
          const decoder = new TextDecoder();
          let result = '';
          for (;;) {
            const { value, done } = await reader!.read();
            if (done) { result += decoder.decode(); break; }
            resetIdle(reject);
            bytes += value.byteLength;
            if (bytes > this.maxTransferBytes) { reject(new OpenCodeError(TRANSPORT_ERRORS.TRANSFER_CAP)); return; }
            result += decoder.decode(value, { stream: true });
          }
          resolve(result);
        })().catch((error) => reject(
          (error as { name?: string } | null)?.name === 'AbortError'
            ? new OpenCodeError(TRANSPORT_ERRORS.ABORT)
            : new OpenCodeError(classifyTransportError(error) ?? TRANSPORT_ERRORS.NETWORK)
        ));
      });
      try { return JSON.parse(text) as T; }
      catch { throw new OpenCodeError(TRANSPORT_ERRORS.INVALID_RESPONSE); }
    } finally {
      if (idle) clearTimeout(idle);
      // Cancel on timeout, cap breach, parse failure, or abort; a completed read is a no-op.
      if (reader) await reader.cancel().catch(() => {});
    }
  }
}

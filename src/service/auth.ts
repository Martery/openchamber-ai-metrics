import type { IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

export const MAX_BODY_BYTES = 64 * 1024;

export function bearerOk(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? '';
  if (!header.startsWith('Bearer ')) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Reads a bounded JSON body. Exactly one callback is invoked:
 * onBody for valid JSON, onError('EMPTY' | 'MALFORMED' | 'TOO_LARGE') otherwise.
 */
export function readBody(
  req: IncomingMessage,
  onBody: (body: unknown) => void,
  onError: (code: 'EMPTY' | 'MALFORMED' | 'TOO_LARGE') => void
): void {
  let size = 0;
  let failed = false;
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => {
    if (failed) return;
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      failed = true;
      chunks.length = 0;
      // Stop reading now so the 413 response can be written, then drain/destroy
      // after the response instead of killing the socket mid-write.
      if (typeof req.pause === 'function') req.pause();
      onError('TOO_LARGE');
      setImmediate(() => {
        if (typeof req.resume === 'function') req.resume();
        req.once('end', () => { if (typeof req.destroy === 'function') req.destroy(); });
      });
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (failed || chunks.length === 0) {
      if (!failed) onError('EMPTY');
      return;
    }
    try { onBody(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
    catch { onError('MALFORMED'); }
  });
}

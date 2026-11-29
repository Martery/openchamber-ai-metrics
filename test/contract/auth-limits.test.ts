import { EventEmitter } from 'node:events';
import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { bearerOk, MAX_BODY_BYTES, readBody } from '../../src/service/auth';
import { isLoopback, readEnv } from '../../src/service/env';

const request = (authorization?: string): any => ({
  headers: authorization ? { authorization } : {}
});

describe('service auth and inbound limits', () => {
  it('accepts only a timing-safe exact bearer token', () => {
    expect(bearerOk(request('Bearer secret-token'), 'secret-token')).toBe(true);
    expect(bearerOk(request('Bearer secret-tokeN'), 'secret-token')).toBe(false);
    expect(bearerOk(request('Basic secret-token'), 'secret-token')).toBe(false);
    expect(bearerOk(request(), 'secret-token')).toBe(false);
  });

  it('returns EMPTY for a missing body', () => {
    const onBody = vi.fn();
    const onError = vi.fn();
    const emitter = new EventEmitter() as any;
    readBody(emitter, onBody, onError);
    emitter.emit('end');
    expect(onBody).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith('EMPTY');
  });

  it('returns MALFORMED for invalid JSON without invoking the handler', () => {
    const emitter = new EventEmitter() as any;
    const onBody = vi.fn();
    const onError = vi.fn();
    readBody(emitter, onBody, onError);
    emitter.emit('data', Buffer.from('{not-json'));
    emitter.emit('end');
    expect(onBody).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith('MALFORMED');
  });

  it('returns TOO_LARGE, stops reading, then destroys after draining', async () => {
    const destroy = vi.fn();
    const pause = vi.fn();
    const resume = vi.fn();
    const emitter = new EventEmitter() as any;
    emitter.destroy = destroy;
    emitter.pause = pause;
    emitter.resume = resume;
    const onBody = vi.fn();
    const onError = vi.fn();
    readBody(emitter, onBody, onError);
    emitter.emit('data', Buffer.alloc(MAX_BODY_BYTES + 1, 0x61));
    expect(pause).toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith('TOO_LARGE');
    emitter.emit('data', Buffer.from('{}'));
    await new Promise((resolve) => setImmediate(resolve));
    emitter.emit('end');
    expect(resume).toHaveBeenCalled();
    expect(destroy).toHaveBeenCalled();
    expect(onBody).not.toHaveBeenCalled();
  });

  it('accepts well-formed small JSON bodies', () => {
    const emitter = new EventEmitter() as any;
    const onBody = vi.fn();
    const onError = vi.fn();
    readBody(emitter, onBody, onError);
    emitter.emit('data', Buffer.from('{"scope":"own"}'));
    emitter.emit('end');
    expect(onBody).toHaveBeenCalledWith({ scope: 'own' });
    expect(onError).not.toHaveBeenCalled();
  });

  it('sends a real 413 JSON response for an oversized HTTP body', async () => {
    const server = http.createServer((req, res) => {
      readBody(req, () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      }, (code) => {
        const status = code === 'TOO_LARGE' ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code, message: 'Request rejected.', retryable: false } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ blob: 'x'.repeat(MAX_BODY_BYTES) })
      });
      expect(response.status).toBe(413);
      const body = await response.json() as { error?: { code?: string } };
      expect(body.error?.code).toBe('TOO_LARGE');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects non-loopback destinations and missing credentials', () => {
    expect(isLoopback('http://127.0.0.1:1234')).toBe(true);
    expect(isLoopback('http://[::1]:1234')).toBe(true);
    expect(isLoopback('http://example.com')).toBe(false);
    expect(isLoopback('https://127.0.0.1')).toBe(false);
    expect(() => readEnv({
      OPENCHAMBER_SERVICE_PORT: '1234', OPENCHAMBER_SERVICE_TOKEN: 't',
      OPENCHAMBER_SERVICE_DATA_DIR: '/tmp', OPENCHAMBER_OPENCODE_URL: 'http://example.com',
      OPENCHAMBER_HOST_CALLBACK_URL: 'http://127.0.0.1:9'
    })).toThrow(/loopback/);
  });
});

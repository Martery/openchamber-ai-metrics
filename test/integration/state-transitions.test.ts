import http from 'node:http';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const freePort = (): Promise<number> => new Promise((resolve) => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1', () => {
    const port = (probe.address() as { port: number }).port;
    probe.close(() => resolve(port));
  });
});

describe('service capture-state transitions', () => {
  it('goes live → reconnecting → catching_up → live after a stream gap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-state-'));
    const servicePort = await freePort();
    let connections = 0;
    const upstream = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/event') {
        connections += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: server.connected\ndata: {}\n\n');
        // A committed live final step is required before the service may be live.
        res.write('event: session.step.ended\ndata: {"sessionID":"ses_x","assistantMessageID":"msg_1"}\n\n');
        if (connections === 1) setTimeout(() => res.end(), 800); // force one gap after the first commit
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (url.pathname === '/api/session') return res.end(JSON.stringify({ data: [], cursor: { next: null } }));
      if (url.pathname === '/api/session/ses_x/message/msg_1') {
        return res.end(JSON.stringify({
          id: 'msg_1', type: 'assistant', agent: 'build',
          model: { id: 'm', providerID: 'opencode' }, cost: 0.01,
          tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 30, write: 10 } },
          time: { created: 1000, firstToken: 1050, streamed: 1200, completed: 1300 }
        }));
      }
      if (url.pathname.includes('/message')) return res.end(JSON.stringify({ data: [], cursor: { next: null } }));
      res.end('{}');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstream.address() as { port: number }).port;
    let service: ChildProcess | null = null;
    try {
      service = spawn(process.execPath, ['service/main.js'], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          OPENCHAMBER_SERVICE_PORT: String(servicePort),
          OPENCHAMBER_SERVICE_TOKEN: 'token',
          OPENCHAMBER_SERVICE_DATA_DIR: dir,
          OPENCHAMBER_OPENCODE_URL: `http://127.0.0.1:${upstreamPort}`,
          OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${upstreamPort}`
        },
        stdio: 'ignore'
      });
      const seen: string[] = [];
      const started = Date.now();
      while (Date.now() - started < 6000) {
        try {
          const response = await fetch(`http://127.0.0.1:${servicePort}/v1/status`, {
            headers: { Authorization: 'Bearer token' }, signal: AbortSignal.timeout(1000)
          });
          const body = await response.json() as any;
          const state = body.data?.captureState;
          if (state && seen[seen.length - 1] !== state) seen.push(state);
          if (seen.filter((s) => s === 'live').length >= 2 && seen.includes('reconnecting') && seen.includes('catching_up')) break;
        } catch { /* service still starting */ }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(seen).toContain('reconnecting');
      expect(seen.filter((s) => s === 'live').length).toBeGreaterThanOrEqual(2);
      const reconnectIndex = seen.indexOf('reconnecting');
      expect(seen.lastIndexOf('live')).toBeGreaterThan(reconnectIndex);
    } finally {
      service?.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 200));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it('does not go live on a commit while resync is still failing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-state-fail-'));
    const servicePort = await freePort();
    let connections = 0;
    let singleReads = 0;
    const stepMessage = {
      id: 'msg_ok', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
      cost: 0.01, tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 30, write: 10 } },
      time: { created: 1000, firstToken: 1050, streamed: 1200, completed: 1300 }
    };
    const upstream = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/event') {
        connections += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (connections === 1) {
          res.write('event: server.connected\ndata: {}\n\n');
          setTimeout(() => res.end(), 800); // gap, after the watch lease is registered
        } else {
          res.write('event: session.step.ended\ndata: {"sessionID":"ses_x","assistantMessageID":"msg_ok"}\n\n');
        }
        return;
      }
      if (/^\/api\/session\/[^/]+\/message\/[^/]+$/.test(url.pathname)) {
        singleReads += 1; // single-message read succeeds → a commit happens
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(stepMessage));
      }
      if (req.url?.includes('/message?')) {
        res.writeHead(500, { 'Content-Type': 'application/json' }); // resync list fails
        return res.end('{"error":"boom"}');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (url.pathname === '/api/session') return res.end(JSON.stringify({ data: [], cursor: { next: null } }));
      res.end('{}');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstream.address() as { port: number }).port;
    let service: ChildProcess | null = null;
    try {
      service = spawn(process.execPath, ['service/main.js'], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          OPENCHAMBER_SERVICE_PORT: String(servicePort),
          OPENCHAMBER_SERVICE_TOKEN: 'token',
          OPENCHAMBER_SERVICE_DATA_DIR: dir,
          OPENCHAMBER_OPENCODE_URL: `http://127.0.0.1:${upstreamPort}`,
          OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${upstreamPort}`
        },
        stdio: 'ignore'
      });
      // Register a watch lease so the gap requires a resync that will fail.
      for (let i = 0; i < 50; i += 1) {
        try {
          const health = await fetch(`http://127.0.0.1:${servicePort}/health`, {
            headers: { Authorization: 'Bearer token' }, signal: AbortSignal.timeout(500)
          });
          if (health.ok) {
            const watched = await fetch(`http://127.0.0.1:${servicePort}/v1/session/ses_x`, {
              headers: { Authorization: 'Bearer token' }, signal: AbortSignal.timeout(500)
            });
            if (watched.ok) break;
          }
        } catch { /* service still starting */ }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      const seen: string[] = [];
      const started = Date.now();
      while (Date.now() - started < 3500) {
        try {
          const response = await fetch(`http://127.0.0.1:${servicePort}/v1/status`, {
            headers: { Authorization: 'Bearer token' }, signal: AbortSignal.timeout(1000)
          });
          const body = await response.json() as any;
          const state = body.data?.captureState;
          if (state && seen[seen.length - 1] !== state) seen.push(state);
        } catch { /* service still starting */ }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      const reconnectIndex = seen.indexOf('reconnecting');
      expect(reconnectIndex).toBeGreaterThanOrEqual(0);
      expect(singleReads).toBeGreaterThan(0); // a commit happened after the gap
      expect(seen.slice(reconnectIndex + 1)).not.toContain('live');
    } finally {
      service?.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 200));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});

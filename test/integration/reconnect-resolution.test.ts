import { describe, expect, it } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TOKEN = 'reconnect-token';
const freePort = (): Promise<number> => new Promise((resolve) => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1', () => { const port = (probe.address() as { port: number }).port; probe.close(() => resolve(port)); });
});

describe('post-exhaustion reconnect resolution', () => {
  it('retries generation-checked resolution until a real host recovers', async () => {
    expect(existsSync(join(process.cwd(), 'service/main.js'))).toBe(true);
    let sessionCalls = 0;
    const upstream = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/event') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: server.connected\ndata: {}\n\n');
        const keepalive = setInterval(() => {
          if (!res.writableEnded) res.write('event: server.connected\ndata: {}\n\n');
        }, 1000);
        req.on('close', () => clearInterval(keepalive));
        return;
      }
      if (url.pathname === '/api/session') {
        sessionCalls += 1;
        if (sessionCalls <= 8) { res.writeHead(503); res.end('{}'); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'ses_live', parentID: null, projectID: 'p', time: { created: 1, updated: 2 } }], cursor: { next: null, previous: null } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [], cursor: { next: null, previous: null } }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const dir = mkdtempSync(join(tmpdir(), 'oc-reconnect-res-'));
    const port = await freePort();
    let service: ChildProcess | null = null;
    try {
      service = spawn(process.execPath, ['service/main.js'], {
        cwd: process.cwd(),
        env: { ...process.env, OPENCHAMBER_SERVICE_PORT: String(port), OPENCHAMBER_SERVICE_TOKEN: TOKEN,
          OPENCHAMBER_SERVICE_DATA_DIR: dir, OPENCHAMBER_OPENCODE_URL: upstreamBase,
          OPENCHAMBER_HOST_CALLBACK_URL: upstreamBase },
        stdio: 'ignore'
      });
      const status = async (): Promise<any> => {
        const response = await fetch(`http://127.0.0.1:${port}/v1/status`, {
          headers: { Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(2000)
        });
        return (await response.json()).data;
      };
      let observedSticky = false;
      let recovered = false;
      const forbiddenStates: string[] = [];
      const started = Date.now();
      while (Date.now() - started < 20_000) {
        try {
          const s = await status();
          const state = s?.captureState;
          if (state === 'source_failure') observedSticky = true;
          const isRecoveryLive = state === 'live' && sessionCalls > 8;
          if (observedSticky && sessionCalls <= 8 && ['catching_up', 'reconnecting', 'live'].includes(state)) {
            forbiddenStates.push(state);
          }
          if (isRecoveryLive) { recovered = true; break; }
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(observedSticky).toBe(true);
      expect(forbiddenStates).toEqual([]);
      expect(recovered).toBe(true);
    } finally {
      service?.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 200));
      upstream.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('overlapping reconnect preserves sticky source_failure until recovery', async () => {
    let sessionCalls = 0;
    let sseConnections = 0;
    let recovering = false;
    const upstream = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/control/recover') {
        recovering = true;
        res.writeHead(200); res.end('{}'); return;
      }
      if (url.pathname === '/api/event') {
        sseConnections += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: server.connected\ndata: {}\n\n');
        if (sseConnections <= 3) {
          // Force overlapping reconnects while startup resolution is failing.
          setTimeout(() => res.end(), 50);
          return;
        }
        const keepalive = setInterval(() => {
          if (!res.writableEnded) res.write('event: server.connected\ndata: {}\n\n');
        }, 1000);
        req.on('close', () => clearInterval(keepalive));
        return;
      }
      if (url.pathname === '/api/session') {
        sessionCalls += 1;
        if (!recovering) { res.writeHead(503); res.end('{}'); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'ses_live', parentID: null, projectID: 'p', time: { created: 1, updated: 2 } }], cursor: { next: null, previous: null } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [], cursor: { next: null, previous: null } }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const dir = mkdtempSync(join(tmpdir(), 'oc-sticky-overlap-'));
    const port = await freePort();
    let service: ChildProcess | null = null;
    try {
      service = spawn(process.execPath, ['service/main.js'], {
        cwd: process.cwd(),
        env: { ...process.env, OPENCHAMBER_SERVICE_PORT: String(port), OPENCHAMBER_SERVICE_TOKEN: TOKEN,
          OPENCHAMBER_SERVICE_DATA_DIR: dir, OPENCHAMBER_OPENCODE_URL: upstreamBase,
          OPENCHAMBER_HOST_CALLBACK_URL: upstreamBase },
        stdio: 'ignore'
      });
      const forbidden: string[] = [];
      let sticky = false;
      let recovered = false;
      let started = Date.now();
      // Phase 1: keep the upstream unavailable and force overlapping reconnects.
      while ((!sticky || sseConnections < 2) && Date.now() - started < 15_000) {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/v1/status`, {
            headers: { Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(2000)
          });
          const state = ((await response.json()).data as any)?.captureState;
          if (state === 'source_failure') sticky = true;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(sseConnections).toBeGreaterThanOrEqual(2); // reconnects overlapped pending resolution
      expect(sticky).toBe(true);
      // Phase 2: continue polling while still unavailable; sticky must never
      // downgrade to catching_up/reconnecting/live.
      started = Date.now();
      while (Date.now() - started < 3000) {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/v1/status`, {
            headers: { Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(2000)
          });
          const state = ((await response.json()).data as any)?.captureState;
          if (state !== 'source_failure' && state !== 'resolving_source') forbidden.push(state);
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(forbidden).toEqual([]);
      // Phase 3: recover and require successful resolution to clear stickiness.
      await fetch(`${upstreamBase}/control/recover`);
      started = Date.now();
      while (Date.now() - started < 15_000) {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/v1/status`, {
            headers: { Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(2000)
          });
          if (((await response.json()).data as any)?.captureState === 'live') { recovered = true; break; }
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(recovered).toBe(true);
    } finally {
      service?.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 200));
      upstream.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});

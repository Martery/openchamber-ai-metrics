import http from 'node:http';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SummaryDTO } from '../../src/shared/contracts';

const TOKEN = 'final-117-token';
const SESSION = 'ses_final117';
const N = 117;

let upstream: http.Server;
let upstreamBase: string;
let dataDir: string;
let service: ChildProcess | null = null;
let servicePort: number;
let messageReads = 0;
const writers = new Set<http.ServerResponse>();

const freePort = (): Promise<number> => new Promise((resolve) => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1', () => {
    const port = (probe.address() as { port: number }).port;
    probe.close(() => resolve(port));
  });
});

const message = (id: string, i: number) => ({
  id, type: 'assistant', agent: 'build',
  model: { id: 'm', providerID: 'opencode', variant: 'high' },
  cost: 0.01, finish: 'stop',
  tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 2, write: 0 } },
  time: { created: 1000 + i, firstToken: 1050 + i, streamed: 1100 + i, completed: 1160 + i },
  content: []
});

async function get(path: string): Promise<{ status: number; body: string }> {
  const response = await fetch(`http://127.0.0.1:${servicePort}${path}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    signal: AbortSignal.timeout(5000)
  });
  return { status: response.status, body: await response.text() };
}

beforeAll(async () => {
  expect(existsSync(join(process.cwd(), 'service/main.js'))).toBe(true);
  upstream = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/api/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: server.connected\ndata: {}\n\n');
      writers.add(res);
      req.on('close', () => writers.delete(res));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (url.pathname === '/api/session') {
      res.end(JSON.stringify({ data: [{ id: SESSION, projectID: 'p', time: { created: 100, updated: 200 } }], cursor: { next: null, previous: null } }));
      return;
    }
    if (url.pathname === `/api/session/${SESSION}`) {
      res.end(JSON.stringify({ id: SESSION, projectID: 'p', cost: 1,
        tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 2, write: 0 } },
        time: { created: 100, updated: 200 } }));
      return;
    }
    const single = /^\/api\/session\/([^/]+)\/message\/([^/]+)$/.exec(url.pathname);
    if (single) {
      messageReads += 1;
      const id = single[2];
      const i = Number(id.replace(/\D/g, '')) || 0;
      res.end(JSON.stringify(message(id, i)));
      return;
    }
    res.end(JSON.stringify({ data: [], cursor: { next: null, previous: null } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  upstreamBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  dataDir = mkdtempSync(join(tmpdir(), 'oc-final117-'));
  servicePort = await freePort();
});

afterAll(async () => {
  service?.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 300));
  writers.clear();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  rmSync(dataDir, { recursive: true, force: true });
});

describe('117 distinct final-message events', () => {
  it('commits exactly 117 rows from exactly 117 single-message reads', async () => {
    service = spawn(process.execPath, ['service/main.js'], {
      cwd: process.cwd(),
      env: { ...process.env,
        OPENCHAMBER_SERVICE_PORT: String(servicePort),
        OPENCHAMBER_SERVICE_TOKEN: TOKEN,
        OPENCHAMBER_SERVICE_DATA_DIR: dataDir,
        OPENCHAMBER_OPENCODE_URL: upstreamBase,
        OPENCHAMBER_HOST_CALLBACK_URL: upstreamBase },
      stdio: 'ignore'
    });
    for (let i = 0; i < 100; i += 1) {
      try { if ((await get('/health')).status === 200) break; } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // Wait for the upstream SSE stream before emitting; frames written before
    // the connection is established cannot be delivered.
    for (let i = 0; i < 100 && writers.size === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(writers.size).toBeGreaterThan(0);

    // Keep the SSE stream alive so the inactivity gap cannot bump generation.
    const keepalive = setInterval(() => {
      for (const writer of writers) writer.write('event: server.connected\ndata: {}\n\n');
    }, 1000);
    try {
      let summary: SummaryDTO | null = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        for (let i = 1; i <= N; i += 1) {
          const frame = `event: session.step.ended\ndata: ${JSON.stringify({ sessionID: SESSION, assistantMessageID: `msg_${i}` })}\n\n`;
          for (const writer of writers) writer.write(frame);
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        for (let i = 0; i < 100; i += 1) {
          const response = await get(`/v1/session/${SESSION}?scope=own`);
          if (response.status === 200) {
            summary = (JSON.parse(response.body) as { data: SummaryDTO }).data;
            if (summary.indexedSteps === N) break;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        if (summary && summary.indexedSteps === N) break;
      }
      expect(summary).not.toBeNull();
      expect(summary!.indexedSteps).toBe(N);
      // Re-emitted frames are deduplicated: exactly one read per distinct message.
      expect(messageReads).toBe(N);

      // The general allocation paths still produce a valid DTO alongside the
      // no-tool/no-retry/no-execution fast paths.
      expect(summary!.failureEvents).toEqual([]);
      expect(summary!.failures.retries).toBe(0);
      expect(summary!.toolOccupiedMs.value).toBe(0);
      expect(summary!.latestSteps).toHaveLength(5);
    } finally {
      clearInterval(keepalive);
    }
  });
});

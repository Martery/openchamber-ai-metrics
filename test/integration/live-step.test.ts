import http from 'node:http';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Envelope, SummaryDTO } from '../../src/shared/contracts';

const TOKEN = 'integration-token';
const SESSION = 'ses_test';
const MESSAGE = 'msg_1';
const CANARY = 'SECRET-PROMPT-CANARY-9f3c';
const stepMessage = {
  id: MESSAGE, type: 'assistant', agent: 'build',
  model: { id: 'hy4-flash-free', providerID: 'opencode', variant: 'high' },
  cost: 0.02, finish: 'stop',
  tokens: { input: 1000, output: 400, reasoning: 100, cache: { read: 300, write: 100 } },
  time: { created: 1000, firstToken: 1500, streamed: 3500, completed: 5000 },
  content: [
    { type: 'text', text: CANARY },
    { type: 'tool', id: 'tool_1', name: 'Bash', time: { created: 3550, ran: 3600, completed: 4200 }, state: { status: 'completed' }, state$input: CANARY }
  ]
};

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

function sendStepEnded(): void {
  const frame = `event: session.step.ended\ndata: ${JSON.stringify({ sessionID: SESSION, assistantMessageID: MESSAGE })}\n\n`;
  const usage = `event: session.usage.updated\ndata: ${JSON.stringify({ sessionID: SESSION })}\n\n`;
  for (const writer of writers) writer.write(frame + usage);
}

async function get(path: string, port = servicePort): Promise<{ status: number; body: string }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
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
      setTimeout(sendStepEnded, 200);
      req.on('close', () => writers.delete(res));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (url.pathname === '/api/session') {
      res.end(JSON.stringify({ data: [{ id: SESSION, projectID: 'proj_test', time: { created: 900, updated: 5000 } }], cursor: { next: null, previous: null } }));
      return;
    }
    if (url.pathname === `/api/session/${SESSION}`) {
      res.end(JSON.stringify({
        id: SESSION, projectID: 'proj_test', cost: 0.03,
        tokens: { input: 1000, output: 400, reasoning: 100, cache: { read: 300, write: 100 } },
        time: { created: 900, updated: 5000 }
      }));
      return;
    }
    if (url.pathname === `/api/session/${SESSION}/message/${MESSAGE}`) {
      messageReads += 1;
      res.end(JSON.stringify(stepMessage));
      return;
    }
    if (url.pathname === `/api/session/${SESSION}/message`) {
      messageReads += 1;
      res.end(JSON.stringify({ data: [stepMessage], cursor: { next: null, previous: null } }));
      return;
    }
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  upstreamBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  dataDir = mkdtempSync(join(tmpdir(), 'oc-ai-metrics-stage1-'));
  servicePort = await freePort();
});

afterAll(async () => {
  service?.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 300));
  writers.clear();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  rmSync(dataDir, { recursive: true, force: true });
});

describe('Stage 1 vertical slice integration', () => {
  it('serves readiness before live work and builds a summary from one live step', async () => {
    const started = Date.now();
    service = spawn(process.execPath, ['service/main.js'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        OPENCHAMBER_SERVICE_PORT: String(servicePort),
        OPENCHAMBER_SERVICE_TOKEN: TOKEN,
        OPENCHAMBER_SERVICE_DATA_DIR: dataDir,
        OPENCHAMBER_OPENCODE_URL: upstreamBase,
        OPENCHAMBER_HOST_CALLBACK_URL: upstreamBase
      },
      stdio: 'ignore'
    });

    let health: { status: number; body: string } | null = null;
    for (let i = 0; i < 100; i += 1) {
      try { health = await get('/health'); if (health.status === 200) break; }
      catch { /* service still starting */ }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(health?.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(15000);

    const unauth = await fetch(`http://127.0.0.1:${servicePort}/health`).then((r) => r.status);
    expect(unauth).toBe(401);

    let summary: SummaryDTO | null = null;
    for (let i = 0; i < 100; i += 1) {
      const response = await get('/v1/session/ses_test?scope=own');
      const parsed = JSON.parse(response.body) as Envelope<SummaryDTO>;
      if (parsed.ok && parsed.data.indexedSteps > 0) { summary = parsed.data; break; }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(summary).not.toBeNull();
    for (let i = 0; i < 60 && summary?.costSource !== 'session_cumulative'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const response = await get('/v1/session/ses_test?scope=own');
      const parsed = JSON.parse(response.body) as Envelope<SummaryDTO>;
      summary = parsed.ok ? parsed.data : null;
    }
    expect(summary!.scope).toBe('own');
    expect(summary!.totalTokens.value).toBe(1900);
    expect(summary!.avgTtftMs.value).toBe(500);
    expect(summary!.generatedTps.value).toBe(250);
    expect(summary!.streamMs.value).toBe(2000);
    expect(summary!.afterStreamMs.value).toBe(1500);
    expect(summary!.dataQualityCount).toBe(0);
    expect(summary!.costSource).toBe('session_cumulative');
    expect(summary!.costLabel).toBe('Session recorded total');
    expect(summary!.sessionRecordedCost.coverage).toMatchObject({ known: 1, total: 1 });
    expect(summary!.costKind).toBe('reported_or_estimated');
    expect(summary!.latestSteps[0].agent).toBe('build');
    expect(summary!.latestSteps[0].model).toBe('opencode/hy4-flash-free#high');
    expect(summary!.historyComplete).toBe(false);
  }, 30000);

  it('deduplicates a repeated final-step event and stores no content', async () => {
    sendStepEnded();
    await new Promise((resolve) => setTimeout(resolve, 600));
    const response = await get('/v1/session/ses_test?scope=own');
    const parsed = JSON.parse(response.body) as Envelope<SummaryDTO>;
    expect(parsed.ok && parsed.data.indexedSteps).toBe(1);
    expect(messageReads).toBe(1); // duplicate step.ended caused no second upstream read

    const files = readdirSync(dataDir).filter((name) => name.endsWith('.sqlite3') || name.includes('sqlite3-'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readFileSync(join(dataDir, file)).toString('latin1')).not.toContain(CANARY);
    }
  });
});

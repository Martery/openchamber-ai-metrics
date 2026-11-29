import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { LiveCapture, FILTER_TYPES } from '../../src/service/live';
import { Backfill } from '../../src/service/backfill';
import { Emitter } from '../../src/service/emit';
import { handleApi, type ApiContext } from '../../src/service/api';

const CANARIES = [
  'CANARY_TEXT_9F3C', 'CANARY_TOOL_INPUT_7A1', 'CANARY_TOOL_OUTPUT_B2',
  'CANARY_ERROR_MESSAGE_D4', 'CANARY_PATH_C_SECRET_FILE', 'FAKE_TOKEN_CANARY',
  'CANARY_REASONING_E7', 'CANARY_ATTACHMENT_F8', 'CANARY_DIFF_G9', 'CANARY_COMMAND_H0'
];
const freePort = (): Promise<number> => new Promise((resolve) => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1', () => { const port = (probe.address() as { port: number }).port; probe.close(() => resolve(port)); });
});

const assistantMessage = {
  id: 'msg_canary', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
  cost: 0.01, finish: 'stop',
  tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 30, write: 10 } },
  time: { created: 1000, firstToken: 1050, streamed: 1200, completed: 1300 },
  content: [
    { type: 'text', text: 'CANARY_TEXT_9F3C' },
    { type: 'tool', id: 't1', name: 'Bash', executed: true,
      state: { input: 'CANARY_TOOL_INPUT_7A1', metadata: { output: 'CANARY_TOOL_OUTPUT_B2' }, status: 'completed' },
      time: { created: 1200, ran: 1210, completed: 1250 } }
  ],
  error: { message: 'CANARY_ERROR_MESSAGE_D4' },
  path: 'CANARY_PATH_C_SECRET_FILE'
};

describe('privacy canaries', () => {
  it('keeps canaries out of SQLite/WAL, logs, service events and panel DTOs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-privacy-'));
    const store = new Store(dir);
    try {
      const source = new SourceState(store);
      let callbackBody = '';
      const callback = http.createServer((_req, res) => {
        const chunks: Buffer[] = [];
        _req.on('data', (chunk: Buffer) => chunks.push(chunk));
        _req.on('end', () => {
          callbackBody = Buffer.concat(chunks).toString('utf8');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"result":{"delivered":true}}');
        });
      });
      await new Promise<void>((resolve) => callback.listen(0, '127.0.0.1', resolve));
      const callbackPort = (callback.address() as { port: number }).port;
      const emitter = new Emitter({
        port: callbackPort, token: 'FAKE_TOKEN_CANARY', dataDir: dir,
        opencodeUrl: 'http://127.0.0.1:1', callbackUrl: `http://127.0.0.1:${callbackPort}`
      });
      const backfillMessage = {
        id: 'msg_backfill', type: 'user',
        content: [
          { type: 'text', text: 'CANARY_TEXT_9F3C' },
          { type: 'reasoning', text: 'CANARY_REASONING_E7' },
          { type: 'attachment', data: 'CANARY_ATTACHMENT_F8' },
          { type: 'diff', text: 'CANARY_DIFF_G9' },
          { type: 'command', text: 'CANARY_COMMAND_H0' }
        ],
        time: { created: 900 }
      };
      const client = {
        baseUrl: 'http://127.0.0.1:1', token: 'FAKE_TOKEN_CANARY',
        acquireSlot: async () => () => {},
        get: async (route: string) => {
          if (route.includes('/message/')) return assistantMessage;
          if (route.includes('/message?')) return { data: [assistantMessage, backfillMessage], cursor: { next: null } };
          if (route === '/api/session/ses_privacy') {
            return { id: 'ses_privacy', projectID: 'p', time: { created: 900, updated: 1300 } };
          }
          if (route.startsWith('/api/session?parentID=')) return { data: [], cursor: { next: null } };
          return { data: [] };
        }
      } as any;
      const live = new LiveCapture(client, store, source,
        { onSessionChanged: () => {}, onReconcile: () => {} },
        { inactivityMs: 500, maxTransferBytes: 1_000_000 });

      const realFetch = globalThis.fetch;
      const encoder = new TextEncoder();
      const frames = FILTER_TYPES.map((type) =>
        `event: ${type}\ndata: ${JSON.stringify({ sessionID: 'ses_privacy', assistantMessageID: type === 'session.step.ended' ? 'msg_canary' : undefined, text: 'CANARY_TEXT_9F3C', tool: { input: 'CANARY_TOOL_INPUT_7A1', output: 'CANARY_TOOL_OUTPUT_B2', metadata: { path: 'CANARY_PATH_C_SECRET_FILE' } }, error: { message: 'CANARY_ERROR_MESSAGE_D4' } })}\n\n`
      ).join('');
      vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/event')) {
          return { ok: true, body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(encoder.encode(frames)); } }) } as unknown as Response;
        }
        return realFetch(input, init);
      });

      live.start();
      await new Promise((resolve) => setTimeout(resolve, 400));
      live.stop();
      const backfill = new Backfill(client, store, source, () => {});
      const { jobId } = backfill.start('ses_privacy', 'own', 'full');
      for (let i = 0; i < 100; i += 1) {
        const job = store.getJob(jobId);
        if (job && ['completed', 'failed', 'paused'].includes(job.state)) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      emitter.hint('ses_privacy', 1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await new Promise<void>((resolve) => callback.close(() => resolve()));
      vi.unstubAllGlobals();

      const ctx: ApiContext = {
        store, source,
        live: { queueDepth: 0, lastEventAt: null, lastResyncAt: null, eventGapCount: 0 } as any,
        backfill: {
          settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 },
          touch: () => {},
          start: () => ({ jobId: 'privacy_job', resumed: false })
        } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const dto = JSON.stringify(handleApi('GET', '/v1/session/ses_privacy', new URLSearchParams('scope=own'), ctx));
      const stepDto = JSON.stringify(handleApi('GET', '/v1/session/ses_privacy/steps', new URLSearchParams(), ctx));
      const breakdownDto = JSON.stringify(handleApi('GET', '/v1/session/ses_privacy/breakdowns', new URLSearchParams('kind=agents'), ctx));
      const allDtoRoutes = [
        '/v1/status', '/v1/sessions', '/v1/settings',
        '/v1/session/ses_privacy', '/v1/session/ses_privacy/steps',
        '/v1/session/ses_privacy/tree', '/v1/jobs/job_missing'
      ].map((path) => JSON.stringify(handleApi('GET', path, new URLSearchParams(), ctx))).join('\n');
      const queues = JSON.stringify([...live.dirtySessions, ...live.resyncSessions]);
      const files = readdirSync(dir).filter((name) => name.endsWith('.sqlite3') || name.includes('sqlite3-') || name.endsWith('.log'));
      const bytes = files.map((name) => readFileSync(join(dir, name)).toString('latin1')).join('\n');
      const breakdownSurfaces = ['agents', 'models', 'tools', 'failures'].map((kind) =>
        JSON.stringify(handleApi('GET', '/v1/session/ses_privacy/breakdowns',
          new URLSearchParams(`kind=${kind}`), ctx))
      ).join('\n');
      const jobDto = JSON.stringify(handleApi('GET', `/v1/jobs/${jobId}`, new URLSearchParams(), ctx));
      const backfillResponse = JSON.stringify(handleApi('POST', '/v1/session/ses_privacy/backfill',
        new URLSearchParams(), ctx, { scope: 'own', mode: 'recent' }));
      const settingsWrite = JSON.stringify(handleApi('POST', '/v1/settings', new URLSearchParams(), ctx,
        { retentionDays: 90, includeArchived: false, backfillLimit: 50 }));
      // Clear is last: it removes rows, but its response is still a DTO surface.
      const clearResponse = JSON.stringify(handleApi('POST', '/v1/data/clear', new URLSearchParams(), ctx,
        { confirmation: 'CLEAR_METRICS' }));
      const allSurfaces = [
        breakdownSurfaces, jobDto, backfillResponse, settingsWrite, clearResponse
      ].join('\n');
      for (const canary of CANARIES) {
        expect(bytes).not.toContain(canary);
        expect(dto).not.toContain(canary);
        expect(stepDto).not.toContain(canary);
        expect(breakdownDto).not.toContain(canary);
        expect(allDtoRoutes).not.toContain(canary);
        expect(breakdownSurfaces).not.toContain(canary);
        expect(jobDto).not.toContain(canary);
        expect(backfillResponse).not.toContain(canary);
        expect(settingsWrite).not.toContain(canary);
        expect(clearResponse).not.toContain(canary);
        expect(queues).not.toContain(canary);
        expect(callbackBody).not.toContain(canary);
      }
      expect(callbackBody).toContain('"sessionId"');
      expect(callbackBody).not.toContain('text');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('captures child-process stdout/stderr under canary-bearing upstream failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-privacy-logs-'));
    const port = await freePort();
    const upstream = http.createServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'CANARY_ERROR_MESSAGE_D4', path: 'CANARY_PATH_C_SECRET_FILE' } }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstream.address() as { port: number }).port;
    const child = spawn(process.execPath, ['service/main.js'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        OPENCHAMBER_SERVICE_PORT: String(port),
        OPENCHAMBER_SERVICE_TOKEN: 'token',
        OPENCHAMBER_SERVICE_DATA_DIR: dir,
        OPENCHAMBER_OPENCODE_URL: `http://127.0.0.1:${upstreamPort}`,
        OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${upstreamPort}`
      }
    });
    let output = '';
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    try {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      for (const canary of CANARIES) expect(output).not.toContain(canary);
      // There is no dedicated log sink; only Node's own warnings may appear.
      const nonNodeLines = output.split(/\r?\n/).filter((line) =>
        !/\(node:\d+\)/.test(line) && !/ExperimentalWarning/.test(line) && !/\(Use `node/.test(line)
      ).filter((line) => line.trim() !== '');
      expect(nonNodeLines).toEqual([]);
    } finally {
      child.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 800));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* child may still hold the DB briefly */ }
    }
  });
});

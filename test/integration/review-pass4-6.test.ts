import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store, hashFields } from '../../src/service/store';
import { handleApi, type ApiContext } from '../../src/service/api';
import { SourceState } from '../../src/service/source';
import { OpenCodeClient } from '../../src/service/opencode';
import { LiveCapture } from '../../src/service/live';
import { Backfill } from '../../src/service/backfill';
import { Reconciler } from '../../src/service/reconcile';
import { failureSummary } from '../../src/shared/retries';
import { SCHEMA_VERSION } from '../../src/service/migrate';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = (): Promise<number> => new Promise((resolve) => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1', () => { const port = (probe.address() as { port: number }).port; probe.close(() => resolve(port)); });
});
function setup(dir: string) {
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  const source = new SourceState(store);
  return { store, source };
}
const hooks = () => ({ onSessionChanged: () => {}, onReconcile: () => {} });

afterEach(() => vi.unstubAllGlobals());

describe('Pass 4 — transport classes and permissions', () => {
  it('distinguishes JSON inactivity, transfer cap, redirect and permission errors', async () => {
    const stalled = new ReadableStream<Uint8Array>({ cancel() {} });
    vi.stubGlobal('fetch', async () => ({ ok: true, status: 200, body: stalled }));
    const client = new OpenCodeClient('http://127.0.0.1:1', 't', { inactivityMs: 40, maxTransferBytes: 10000 });
    await expect(client.get('/api/project')).rejects.toMatchObject({ code: 'JSON_INACTIVITY' });

    vi.stubGlobal('fetch', async () => ({
      ok: true, status: 200,
      body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('x'.repeat(50))); } })
    }));
    const capped = new OpenCodeClient('http://127.0.0.1:1', 't', { inactivityMs: 1000, maxTransferBytes: 10 });
    await expect(capped.get('/api/project')).rejects.toMatchObject({ code: 'TRANSFER_CAP_EXCEEDED' });

    vi.stubGlobal('fetch', async () => { throw new TypeError('redirect'); });
    await expect(capped.get('/api/project')).rejects.toMatchObject({ code: 'REDIRECT_REFUSED' });

    vi.stubGlobal('fetch', async () => ({ ok: false, status: 403 }));
    await expect(capped.get('/api/project')).rejects.toMatchObject({ code: 'PERMISSION_REQUIRED', status: 403 });
  });

  it('keeps network errors distinct from redirects and maps HTTP 413 to CAP_EXCEEDED', async () => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('failed to fetch'); });
    const client = new OpenCodeClient('http://127.0.0.1:1', 't', { inactivityMs: 1000, maxTransferBytes: 1000 });
    await expect(client.get('/api/project')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });

    vi.stubGlobal('fetch', async () => ({ ok: false, status: 413 }));
    await expect(client.get('/api/project')).rejects.toMatchObject({ code: 'CAP_EXCEEDED', status: 413 });

    vi.stubGlobal('fetch', async () => { throw new TypeError('redirect is not allowed'); });
    await expect(client.get('/api/project')).rejects.toMatchObject({ code: 'REDIRECT_REFUSED' });
  });

  it('JSON 401/403 blocks reads from backfill, reconcile and final-step paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p4-jsonperm-'));
    const { store, source } = setup(dir);
    try {
      const deny: any = {
        baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {},
        get: async () => { throw Object.assign(new Error('denied'), { code: 'PERMISSION_REQUIRED', status: 401 }); }
      };
      const backfill = new Backfill(deny, store, source, () => {});
      const reconcile = new Reconciler(deny, store, source, () => {});
      const live = new LiveCapture(deny, store, source, hooks());
      const { jobId } = backfill.start('ses_x', 'own', 'full');
      await wait(60);
      expect(backfill.getJob(jobId)?.errorClass).toBe('PERMISSION_REQUIRED');
      await (reconcile as any).refresh('ses_x');
      await (live as any).fetchAndCommit(source.capture(), 'ses_x', 'msg_x', 'perm-dedupe');
      expect(source.readBlocked).toBe(true);
      expect(live.permissionRequired).toBe(true);
      live.stop(); reconcile.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('negotiates fallback only on 400; 403 blocks reads without retry or unfiltered stream', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p4-sse-'));
    const { store, source } = setup(dir);
    try {
      const statuses = [400, 400];
      let calls = 0;
      vi.stubGlobal('fetch', async () => {
        const status = statuses[Math.min(calls, statuses.length - 1)];
        calls += 1;
        return { ok: status < 400, status } as unknown as Response;
      });
      const live = new LiveCapture({ baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {}, get: async () => ({}) } as any,
        store, source, hooks(), { inactivityMs: 1000 });
      live.start();
      await wait(80);
      live.stop();
      expect(calls).toBe(2); // full + fallback only
      expect((live as any).historyOnly).toBe(true);

      calls = 0;
      vi.stubGlobal('fetch', async () => { calls += 1; return { ok: false, status: 403 } as unknown as Response; });
      const denied = new LiveCapture({ baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {}, get: async () => ({}) } as any,
        store, source, hooks());
      denied.start();
      await wait(80);
      denied.stop();
      expect(calls).toBe(1); // no fallback and no reconnect retry
      expect(source.readBlocked).toBe(true);
      expect(denied.permissionRequired).toBe(true);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('surfaces permission failures in backfill, reconcile and final-step paths without new reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p4-perm-'));
    const { store, source } = setup(dir);
    try {
      let reads = 0;
      const client: any = {
        baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {},
        get: async () => { reads += 1; return { id: 'ses_x', time: { created: 1, updated: 2 } }; }
      };
      const backfill = new Backfill(client, store, source, () => {});
      const reconcile = new Reconciler(client, store, source, () => {});
      const live = new LiveCapture(client, store, source, hooks());
      source.blockReads();
      const { jobId } = backfill.start('ses_x', 'own', 'full');
      await wait(60);
      expect(backfill.getJob(jobId)?.errorClass).toBe('PERMISSION_REQUIRED');
      await (reconcile as any).refresh('ses_x');
      await (live as any).finalStep(source.capture(), 'ses_x', 'msg_x', {
        type: 'session.step.ended', eventId: null, sessionId: 'ses_x', assistantMessageId: 'msg_x',
        attempt: null, at: null, errorType: null, errorStatus: null, tokens: null, costUsd: null, status: null
      });
      expect(reads).toBe(0);
      live.stop(); reconcile.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('Pass 5 — readiness truth table (no first-commit gate)', () => {
  it('reaches live from current-generation resolution plus stream/resync readiness without a new live event', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p5-gate-'));
    const { store, source } = setup(dir);
    try {
      const states: string[] = [];
      const firstCommits: string[] = [];
      const client: any = {
        baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {},
        get: async () => ({
          id: 'msg1', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
          cost: 0.01, tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 2, write: 0 } },
          time: { created: 100, firstToken: 150, streamed: 200, completed: 300 }
        })
      };
      const live = new LiveCapture(client, store, source, {
        ...hooks(), onCaptureState: (s) => states.push(s), onFirstCommit: (id) => firstCommits.push(id)
      });
      live.start();
      (live as any).streamReady = true;
      // Readiness requires a current-generation resolution, not a final commit.
      live.setSourceResolutionGeneration(source.capture() - 1);
      live.completeInitialResync();
      expect(live.readyForLive).toBe(false);
      expect(states).not.toContain('live');
      live.setSourceResolutionGeneration(source.capture());
      (live as any).emitState();
      expect(live.readyForLive).toBe(true);
      expect(states).toContain('live');
      // Ordinary backfill/reconcile/live commits never clear resync ownership.
      (live as any).onSessionChanged?.('ses_x');
      expect(live.readyForLive).toBe(true);
      await (live as any).fetchAndCommit(source.capture(), 'ses_x', 'msg1', 'dedupe-1');
      expect(firstCommits).toContain('ses_x');
      expect(live.readyForLive).toBe(true);

      live.resetAfterClear();
      expect(live.readyForLive).toBe(false);
      expect(states[states.length - 1]).toBe('catching_up');
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

const finalEvent = (type: string, status: string | null = null) => ({
  type, eventId: null, sessionId: 'ses_x', assistantMessageId: 'msg1',
  attempt: null, at: null, errorType: null, errorStatus: null,
  tokens: { input: 12, output: 5, reasoning: 2, cacheRead: 3, cacheWrite: 1 },
  costUsd: 0.02, status
});

describe('Pass 6 — unreadable and interrupted steps', () => {
  it('persists a partial step from an unreadable final event and upgrades it later', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p6-partial-'));
    const { store, source } = setup(dir);
    try {
      let unreadable = true;
      const client: any = { get: async () => {
        if (unreadable) throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' });
        return {
          id: 'msg1', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
          cost: 0.02, tokens: { input: 12, output: 5, reasoning: 2, cache: { read: 3, write: 1 } },
          time: { created: 100, firstToken: 150, streamed: 200, completed: 300 }
        };
      } };
      store.upsertSession(source.sourceId, { sessionId: 'ses_x', parentId: null, projectId: null, createdAt: 1,
        activityAt: null, archived: 0, deleted: 0, historyState: 'complete', indexedCount: 0,
        oldestIndexedAt: null, newestIndexedAt: null, liveCaptureStart: null, costUsd: null,
        input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null,
        observedAt: null, metadataObservedAt: null }, source.capture(), source.capture());
      const first = new LiveCapture(client, store, source, hooks());
      await (first as any).fetchAndCommit(source.capture(), 'ses_x', 'msg1', 'd1', finalEvent('session.step.ended'));
      const partial = store.allSteps('ses_x')[0];
      expect(partial.outcome).toBe('timing_unavailable');
      expect(partial.timing.created).toBeNull();
      expect(partial.eventTokens).toMatchObject({ input: 12, cacheWrite: 1 });
      expect(store.sessionSnapshot('ses_x')?.historyState).toBe('partial');
      first.stop();

      unreadable = false;
      const second = new LiveCapture(client, store, source, hooks());
      await (second as any).fetchAndCommit(source.capture(), 'ses_x', 'msg1', 'd2', finalEvent('session.step.ended'));
      const upgraded = store.allSteps('ses_x')[0];
      expect(upgraded.timing.created).toBe(100);
      expect(upgraded.outcome).toBe('completed');
      second.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('marks interrupted/failed outcomes distinctly and excludes interruptions from the failure denominator', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p6-outcome-'));
    const { store, source } = setup(dir);
    try {
      const client: any = { get: async () => { throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' }); } };
      const live = new LiveCapture(client, store, source, hooks());
      await (live as any).fetchAndCommit(source.capture(), 'ses_x', 'msg_i', 'di', finalEvent('session.step.failed', 'interrupted'));
      await (live as any).fetchAndCommit(source.capture(), 'ses_x', 'msg_f', 'df', finalEvent('session.step.failed', 'error'));
      const outcomes = store.allSteps('ses_x').map((s) => s.outcome);
      expect(outcomes).toContain('interrupted');
      expect(outcomes).toContain('failed');
      const summary = failureSummary([], [], 1, 0,
        { known: 2, total: 2, complete: true }, true, 0);
      expect(summary.failureRateDenominator).toBe(1);
      expect(summary.interruptions).toBe(0); // step-level interruptions are in outcome, not execution events
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps partial rows re-readable, preserves repeated failures and upgrades later', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p6-reupgrade-'));
    const { store, source } = setup(dir);
    try {
      let readable = false;
      const client: any = { get: async () => {
        if (!readable) throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' });
        return {
          id: 'msg1', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
          cost: 0.02, tokens: { input: 12, output: 5, reasoning: 2, cache: { read: 3, write: 1 } },
          time: { created: 100, firstToken: 150, streamed: 200, completed: 300 }
        };
      } };
      const live = new LiveCapture(client, store, source, hooks());
      const event = finalEvent('session.step.ended');
      await (live as any).fetchAndCommit(source.capture(), 'ses_x', 'msg1', 'dedupe-again', event);
      expect(store.isPartialStep(source.sourceId, 'ses_x', 'msg1')).toBe(true);
      expect((live as any).completedReads.has('dedupe-again')).toBe(false);
      await (live as any).fetchAndCommit(source.capture(), 'ses_x', 'msg1', 'dedupe-again', event);
      expect(store.allSteps('ses_x')).toHaveLength(1); // repeated failure does not duplicate
      expect(store.sessionSnapshot('ses_x')?.indexedCount).toBe(1);

      readable = true;
      await (live as any).finalStep(source.capture(), 'ses_x', 'msg1', event);
      const upgraded = store.allSteps('ses_x')[0];
      expect(upgraded.outcome).toBe('completed');
      expect(upgraded.timing.created).toBe(100);
      expect(store.allSteps('ses_x')).toHaveLength(1);
      expect(store.sessionSnapshot('ses_x')?.indexedCount).toBe(1); // no double count
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('exposes interrupted status and counts in step/latest/tree/failure DTOs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p6-dto-'));
    const { store, source } = setup(dir);
    try {
      store.upsertSession(source.sourceId, { sessionId: 'ses_x', parentId: null, projectId: null, createdAt: 1,
        activityAt: null, archived: 0, deleted: 0, historyState: 'partial', indexedCount: 0,
        oldestIndexedAt: null, newestIndexedAt: null, liveCaptureStart: null, costUsd: null,
        input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null,
        observedAt: null, metadataObservedAt: null }, source.capture(), source.capture());
      const mk = (id: string, created: number, outcome: 'interrupted' | 'completed') => ({
        messageId: id, sessionId: 'ses_x', turnId: null, agent: 'build', providerId: 'opencode',
        modelId: 'm', modelVariant: null,
        timing: outcome === 'interrupted'
          ? { created, firstToken: null, streamed: null, completed: null }
          : { created, firstToken: created + 40, streamed: created + 100, completed: created + 160 },
        tokens: { input: 10, output: 4, reasoning: 1, cacheRead: 2, cacheWrite: 0 },
        costUsd: 0.01, costSource: 'assistant_message' as const, costKind: 'reported_or_estimated' as const,
        finish: null, errorType: null, errorStatus: null, outcome,
        fieldHash: hashFields(id)
      });
      store.commitFinalStep(source.sourceId, mk('msg_ok', 100, 'completed'), [], null, source.capture(), () => source.capture());
      store.commitFinalStep(source.sourceId, mk('msg_int', 200, 'interrupted'), [], null, source.capture(), () => source.capture());
      const ctx: ApiContext = {
        store, source: source as any, live: {} as any, backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const summary = (handleApi('GET', '/v1/session/ses_x', new URLSearchParams('scope=own'), ctx) as any).data;
      expect(summary.latestSteps[0].status).toBe('interrupted');
      expect(summary.latestSteps[0].partial).toBe(true);
      const tree = (handleApi('GET', '/v1/session/ses_x/tree', new URLSearchParams('scope=tree&limit=10'), ctx) as any).data.items[0];
      expect(tree.status).toBe('interrupted');
      expect(tree.interruptedSteps).toBe(1);
      const failures = (handleApi('GET', '/v1/session/ses_x/breakdowns', new URLSearchParams('kind=failures&limit=10'), ctx) as any).data.items[0];
      expect(failures.interruptedSteps).toBe(1);
      expect(failures.failureRateDenominator).toBe(1);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('migrates to schema v4 and preserves partial-step fields after reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p6-migrate-'));
    let store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      expect(SCHEMA_VERSION).toBe(7);
      store.upsertSession('src', { sessionId: 'ses_x', parentId: null, projectId: null, createdAt: 1,
        activityAt: null, archived: 0, deleted: 0, historyState: 'partial', indexedCount: 0,
        oldestIndexedAt: null, newestIndexedAt: null, liveCaptureStart: null, costUsd: null,
        input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null,
        observedAt: null, metadataObservedAt: null }, 1);
      store.commitFinalStep('src', {
        messageId: 'msg1', sessionId: 'ses_x', turnId: null, agent: null, providerId: null,
        modelId: null, modelVariant: null,
        timing: { created: null, firstToken: null, streamed: null, completed: null },
        tokens: { input: 12, output: 5, reasoning: 2, cacheRead: 3, cacheWrite: 1 },
        costUsd: 0.02, costSource: null, costKind: null, finish: null,
        errorType: null, errorStatus: null, eventType: 'session.step.ended',
        eventTokens: { input: 12 }, eventCostUsd: 0.02, eventStatus: null,
        outcome: 'timing_unavailable', persistence: 'partial', fieldHash: 'partial'
      }, [], null, 1, () => 1);
      store.close();
      store = new Store(dir);
      expect(store.allSteps('ses_x')[0]).toMatchObject({
        outcome: 'timing_unavailable', eventCostUsd: 0.02, persistence: 'partial'
      });
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('Pass 4–6 blocker regressions', () => {
  it('propagates a startup JSON 401 to permission_required without history_only or reconnect', async () => {
    let eventCalls = 0;
    const upstream = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/event') {
        eventCalls += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: server.connected\ndata: {}\n\n');
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"error":"denied"}');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstream.address() as { port: number }).port;
    const servicePort = await freePort();
    const dir = mkdtempSync(join(tmpdir(), 'oc-p4-startup-'));
    let service: ChildProcess | null = null;
    try {
      service = spawn(process.execPath, ['service/main.js'], {
        cwd: process.cwd(), stdio: 'ignore',
        env: {
          ...process.env,
          OPENCHAMBER_SERVICE_PORT: String(servicePort), OPENCHAMBER_SERVICE_TOKEN: 'token',
          OPENCHAMBER_SERVICE_DATA_DIR: dir,
          OPENCHAMBER_OPENCODE_URL: `http://127.0.0.1:${upstreamPort}`,
          OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${upstreamPort}`
        }
      });
      let state = '';
      const started = Date.now();
      while (Date.now() - started < 4000) {
        try {
          const response = await fetch(`http://127.0.0.1:${servicePort}/v1/status`, {
            headers: { Authorization: 'Bearer token' }, signal: AbortSignal.timeout(500)
          });
          state = ((await response.json()) as any).data?.captureState ?? '';
          if (state === 'permission_required') break;
        } catch {}
        await wait(50);
      }
      expect(state).toBe('permission_required');
      expect(state).not.toBe('history_only');
      expect(eventCalls).toBe(1);
    } finally {
      service?.kill('SIGTERM');
      await wait(200);
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('derives authoritative interrupted from message finish/status and reflects it in tree state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p6-authoritative-'));
    const { store, source } = setup(dir);
    try {
      store.upsertSession(source.sourceId, { sessionId: 'ses_x', parentId: null, projectId: null, createdAt: 1,
        activityAt: null, archived: 0, deleted: 0, historyState: 'complete', indexedCount: 0,
        oldestIndexedAt: null, newestIndexedAt: null, liveCaptureStart: null, costUsd: null,
        input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null,
        observedAt: null, metadataObservedAt: null }, source.capture(), source.capture());
      const client: any = { get: async () => ({
        id: 'msg1', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
        cost: 0.01, finish: 'interrupted', errorType: null,
        tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 2, write: 0 } },
        time: { created: 100, firstToken: 150, streamed: 200, completed: 300 }
      }) };
      const live = new LiveCapture(client, store, source, hooks());
      await (live as any).fetchAndCommit(source.capture(), 'ses_x', 'msg1', 'auth-int', finalEvent('session.step.ended'));
      const step = store.allSteps('ses_x')[0];
      expect(step.outcome).toBe('interrupted');
      expect(step.persistence).toBe('authoritative');
      const ctx: ApiContext = {
        store, source: source as any, live: {} as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const tree = (handleApi('GET', '/v1/session/ses_x/tree', new URLSearchParams('scope=tree&limit=10'), ctx) as any).data.items[0];
      expect(tree.state).toBe('interrupted');
      expect(tree.status).toBe('interrupted');
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps partial and authoritative rows distinguishable and dedupes authoritative rows permanently', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p6-flag-'));
    const { store, source } = setup(dir);
    try {
      const client: any = { get: async () => { throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' }); } };
      const live = new LiveCapture(client, store, source, hooks());
      const event = finalEvent('session.step.ended');
      await (live as any).fetchAndCommit(source.capture(), 'ses_x', 'msg1', 'flag-1', event);
      expect(store.isPartialStep(source.sourceId, 'ses_x', 'msg1')).toBe(true);
      expect(store.allSteps('ses_x')[0].persistence).toBe('partial');
      const authoritative = store.allSteps('ses_x')[0];
      store.commitFinalStep(source.sourceId, { ...authoritative, outcome: 'interrupted', persistence: 'authoritative', fieldHash: 'authoritative' },
        [], null, source.capture(), () => source.capture());
      expect(store.isPartialStep(source.sourceId, 'ses_x', 'msg1')).toBe(false);
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('recognizes Undici redirect causes and body-read network errors', async () => {
    const undici = Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_REDIRECT' } });
    vi.stubGlobal('fetch', async () => { throw undici; });
    const client = new OpenCodeClient('http://127.0.0.1:1', 't', { inactivityMs: 1000, maxTransferBytes: 1000 });
    await expect(client.get('/api/project')).rejects.toMatchObject({ code: 'REDIRECT_REFUSED' });

    const network = Object.assign(new Error('socket hang up'), { cause: { code: 'ECONNRESET' } });
    vi.stubGlobal('fetch', async () => ({
      ok: true, status: 200,
      body: new ReadableStream<Uint8Array>({ start(controller) { controller.error(network); } })
    }));
    await expect(client.get('/api/project')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('classifies redirect by cause and body-read abort by error name', async () => {
    const redirectError = Object.assign(new TypeError('request failed'), { cause: { code: 'ERR_TOO_MANY_REDIRECTS' } });
    vi.stubGlobal('fetch', async () => { throw redirectError; });
    const client = new OpenCodeClient('http://127.0.0.1:1', 't', { inactivityMs: 1000, maxTransferBytes: 1000 });
    await expect(client.get('/api/project')).rejects.toMatchObject({ code: 'REDIRECT_REFUSED' });

    const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
    vi.stubGlobal('fetch', async () => ({
      ok: true, status: 200,
      body: new ReadableStream<Uint8Array>({ start(controller) { controller.error(abortError); } })
    }));
    await expect(client.get('/api/project')).rejects.toMatchObject({ code: 'ABORTED' });
  });
});

describe('Final Pass 4–6 blockers', () => {
  it('stops every backfill page, resync retry and final-step retry after a permission failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-final-perm-'));
    const { store, source } = setup(dir);
    let notified = 0;
    try {
      let reads = 0;
      const client: any = {
        baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {},
        get: async () => { reads += 1; throw Object.assign(new Error('denied'), { code: 'PERMISSION_REQUIRED', status: 401 }); }
      };
      const backfill = new Backfill(client, store, source, () => {}, () => { notified += 1; });
      const reconcile = new Reconciler(client, store, source, () => {}, () => { notified += 1; });
      const live = new LiveCapture(client, store, source, hooks());
      const { jobId } = backfill.start('ses_x', 'own', 'full');
      await wait(80);
      const readsAfterBackfill = reads;
      expect(backfill.getJob(jobId)?.errorClass).toBe('PERMISSION_REQUIRED');
      expect(source.readBlocked).toBe(true);
      expect(notified).toBeGreaterThanOrEqual(1);

      await (reconcile as any).refresh('ses_x');
      (live as any).scheduleResyncRetry('ses_x');
      await (live as any).fetchAndCommit(source.capture(), 'ses_x', 'msg_x', 'perm-final');
      await wait(80);
      expect(reads).toBe(readsAfterBackfill); // no further reads or retries
      live.stop(); reconcile.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('migrates legacy partial rows to persistence=partial on v4→v5 reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-final-migrate-'));
    let store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.commitFinalStep('src', {
        messageId: 'msg_legacy', sessionId: 'ses_x', turnId: null, agent: null,
        providerId: null, modelId: null, modelVariant: null,
        timing: { created: null, firstToken: null, streamed: null, completed: null },
        tokens: { input: 1, output: null, reasoning: null, cacheRead: null, cacheWrite: null },
        costUsd: null, costSource: null, costKind: null, finish: null,
        errorType: null, errorStatus: null, eventType: 'session.step.ended',
        outcome: 'timing_unavailable', persistence: 'partial', fieldHash: 'legacy'
      }, [], null, 1, () => 1);
      // Simulate a pre-v5 file: remove the v5/v6 columns and downgrade the marker.
      store.db.exec('ALTER TABLE steps RENAME COLUMN persistence TO persistence_old');
      store.db.exec('ALTER TABLE steps RENAME COLUMN event_at TO event_at_old');
      store.db.exec('PRAGMA user_version = 4');
      store.close();
      store = new Store(dir);
      const row = store.allSteps('ses_x')[0];
      expect(row.persistence).toBe('partial');
      expect(store.isPartialStep('src', 'ses_x', 'msg_legacy')).toBe(true);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('API excludes interrupted-with-error rows from step_failed and failed steps', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-final-api-int-'));
    const { store, source } = setup(dir);
    try {
      store.upsertSession(source.sourceId, { sessionId: 'ses_x', parentId: null, projectId: null, createdAt: 1,
        activityAt: null, archived: 0, deleted: 0, historyState: 'partial', indexedCount: 0,
        oldestIndexedAt: null, newestIndexedAt: null, liveCaptureStart: null, costUsd: null,
        input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null,
        observedAt: null, metadataObservedAt: null }, source.capture(), source.capture());
      store.commitFinalStep(source.sourceId, {
        messageId: 'msg_int', sessionId: 'ses_x', turnId: null, agent: null, providerId: null,
        modelId: null, modelVariant: null,
        timing: { created: null, firstToken: null, streamed: null, completed: null },
        tokens: { input: 1, output: null, reasoning: null, cacheRead: null, cacheWrite: null },
        costUsd: null, costSource: null, costKind: null, finish: 'interrupted',
        errorType: 'rate_limit', errorStatus: 429, outcome: 'interrupted',
        persistence: 'partial', eventAt: 500, fieldHash: 'int-error'
      }, [], null, source.capture(), () => source.capture());
      const ctx: ApiContext = {
        store, source: source as any, live: {} as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const summary = (handleApi('GET', '/v1/session/ses_x', new URLSearchParams('scope=own'), ctx) as any).data;
      expect(summary.failureEvents.some((event: any) => event.kind === 'step_failed')).toBe(false);
      expect(summary.failures.failedSteps).toBe(0);
      expect(summary.failures.interruptedSteps).toBe(1);
      const failures = (handleApi('GET', '/v1/session/ses_x/breakdowns', new URLSearchParams('kind=failures&limit=10'), ctx) as any).data.items[0];
      expect(failures.failedSteps).toBe(0);
      expect(failures.failureRateDenominator).toBe(0);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('a timestamp-less partial interrupted step still updates tree state from its event time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-final-tree-int-'));
    const { store, source } = setup(dir);
    try {
      store.upsertSession(source.sourceId, { sessionId: 'ses_x', parentId: null, projectId: null, createdAt: 1,
        activityAt: null, archived: 0, deleted: 0, historyState: 'partial', indexedCount: 0,
        oldestIndexedAt: null, newestIndexedAt: null, liveCaptureStart: null, costUsd: null,
        input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null,
        observedAt: null, metadataObservedAt: null }, source.capture(), source.capture());
      store.commitFinalStep(source.sourceId, {
        messageId: 'msg_int', sessionId: 'ses_x', turnId: null, agent: null, providerId: null,
        modelId: null, modelVariant: null,
        timing: { created: null, firstToken: null, streamed: null, completed: null },
        tokens: { input: 1, output: null, reasoning: null, cacheRead: null, cacheWrite: null },
        costUsd: null, costSource: null, costKind: null, finish: 'interrupted',
        errorType: null, errorStatus: null, outcome: 'interrupted',
        persistence: 'partial', eventAt: 700, fieldHash: 'tree-int'
      }, [], null, source.capture(), () => source.capture());
      expect(store.sessionSnapshot('ses_x')?.activityAt).toBeNull(); // no fabricated activity
      const ctx: ApiContext = {
        store, source: source as any, live: {} as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const tree = (handleApi('GET', '/v1/session/ses_x/tree', new URLSearchParams('scope=tree&limit=10'), ctx) as any).data.items[0];
      expect(tree.state).toBe('interrupted');
      expect(tree.status).toBe('interrupted');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('interruption wins over errorType and is excluded from failed-step counts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-final-int-'));
    const { store, source } = setup(dir);
    try {
      const client: any = {
        baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {},
        get: async () => ({
          id: 'msg_i', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
          cost: 0.01, finish: 'interrupted', errorType: 'rate_limit', errorStatus: 429,
          tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 2, write: 0 } },
          time: { created: 100, firstToken: 150, streamed: 200, completed: 300 }
        })
      };
      const live = new LiveCapture(client, store, source, hooks());
      const event = { ...finalEvent('session.step.failed'), status: 'interrupted', errorType: 'rate_limit' };
      await (live as any).fetchAndCommit(source.capture(), 'ses_x', 'msg_i', 'int-wins', event);
      const step = store.allSteps('ses_x')[0];
      expect(step.outcome).toBe('interrupted');
      const failures = failureSummary([], [], 0, 0, { known: 1, total: 1, complete: true }, true, 0, 1);
      expect(failures.failureRateDenominator).toBe(0);
      expect(failures.interruptedSteps).toBe(1);
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('preserves eventAt and interrupted tree state across a Store reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-final-reopen-int-'));
    let store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      const source = new SourceState(store);
      store.upsertSession(source.sourceId, { sessionId: 'ses_x', parentId: null, projectId: null, createdAt: 1,
        activityAt: null, archived: 0, deleted: 0, historyState: 'partial', indexedCount: 0,
        oldestIndexedAt: null, newestIndexedAt: null, liveCaptureStart: null, costUsd: null,
        input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null,
        observedAt: null, metadataObservedAt: null }, source.capture(), source.capture());
      store.commitFinalStep(source.sourceId, {
        messageId: 'msg_partial_int', sessionId: 'ses_x', turnId: null, agent: null,
        providerId: null, modelId: null, modelVariant: null,
        timing: { created: null, firstToken: null, streamed: null, completed: null },
        tokens: { input: 1, output: null, reasoning: null, cacheRead: null, cacheWrite: null },
        costUsd: null, costSource: null, costKind: null, finish: 'interrupted',
        errorType: null, errorStatus: null, outcome: 'interrupted',
        persistence: 'partial', eventAt: 700, fieldHash: 'reopen-partial-int'
      }, [], null, source.capture(), () => source.capture());
      store.close();
      store = new Store(dir);
      const reopened = store.allSteps('ses_x')[0];
      expect(reopened.eventAt).toBe(700);
      expect(reopened.persistence).toBe('partial');
      expect(reopened.outcome).toBe('interrupted');
      expect(reopened.timing.created).toBeNull();
      expect(store.sessionSnapshot('ses_x')?.activityAt).toBeNull();

      const reopenedSource = new SourceState(store);
      const ctx: ApiContext = {
        store, source: reopenedSource as any, live: {} as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const tree = (handleApi('GET', '/v1/session/ses_x/tree', new URLSearchParams('scope=tree&limit=10'), ctx) as any).data.items[0];
      expect(tree.state).toBe('interrupted');
      expect(tree.status).toBe('interrupted');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

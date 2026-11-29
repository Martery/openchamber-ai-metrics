import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Store, hashFields, type SessionSnapshot, type ToolRow } from '../../src/service/store';
import { OpenCodeClient } from '../../src/service/opencode';
import { LiveCapture } from '../../src/service/live';
import type { StepMetrics } from '../../src/shared/contracts';

const step: StepMetrics = {
  messageId: 'm1', sessionId: 's1', turnId: null, agent: 'build', providerId: 'opencode',
  modelId: 'm', modelVariant: null,
  timing: { created: 1000, firstToken: 1500, streamed: 3500, completed: 5000 },
  tokens: { input: 100, output: 40, reasoning: 10, cacheRead: 30, cacheWrite: 10 },
  costUsd: 0.02, costSource: 'assistant_message', costKind: 'reported_or_estimated',
  finish: 'stop', errorType: null, errorStatus: null, fieldHash: hashFields({ m: 1 })
};
const message = {
  id: 'm1', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
  cost: 0.02, finish: 'stop',
  tokens: step.tokens,
  time: step.timing
};

describe('atomic generation-checked commit', () => {
  it('rolls back the whole batch when the generation changed before commit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-rollback-'));
    const store = new Store(dir);
    try {
      const result = store.commitFinalStep('src1', step, [], null, 1, () => 2);
      expect(result).toBe(false);
      expect(store.hasStep('src1', 's1', 'm1')).toBe(false);
      expect(store.aggregateVersion('s1')).toBe(0);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('global upstream read slots', () => {
  let server: http.Server;
  let base: string;
  beforeAll(async () => {
    server = http.createServer((_req, res) => { res.writeHead(200); res.end('{}'); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  it('caps slots at two and makes a third caller wait for a release', async () => {
    const client = new OpenCodeClient(base, 't');
    const releaseA = await client.acquireSlot();
    const releaseB = await client.acquireSlot();
    let acquired = false;
    const waiting = client.acquireSlot().then(() => { acquired = true; });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(acquired).toBe(false);
    releaseA();
    await waiting;
    expect(acquired).toBe(true);
    releaseB();
  });
});

function sseStream(chunks: string[], cancelSpy?: () => void): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      chunks.forEach((chunk, index) => setTimeout(() => {
        try { controller.enqueue(encoder.encode(chunk)); } catch { /* stream already cancelled */ }
      }, index * 30));
    },
    cancel() { cancelSpy?.(); }
  });
}

describe('live SSE transport', () => {
  it('resets the inactivity timer on every chunk', async () => {
    const reconcilations: string[] = [];
    const client = {
      baseUrl: 'http://127.0.0.1:1', token: 't',
      acquireSlot: async () => () => {},
      get: async () => message
    } as any;
    const store = { hasStep: () => false, sessionSnapshot: () => null, commitFinalStep: () => true } as any;
    const source = { sourceId: 'src1', capture: () => 1, isValid: () => true } as any;
    const live = new LiveCapture(client, store, source, {
      onSessionChanged: () => {},
      onReconcile: (id) => reconcilations.push(id)
    }, { inactivityMs: 90, maxTransferBytes: 1_000_000 });
    const frames = Array.from({ length: 4 }, () => 'event: session.usage.updated\ndata: {"sessionID":"s1"}\n\n');
    vi.stubGlobal('fetch', async () => ({ ok: true, body: sseStream(frames) }));
    live.start();
    await new Promise((resolve) => setTimeout(resolve, 350));
    live.stop();
    vi.unstubAllGlobals();
    expect(reconcilations.length).toBeGreaterThanOrEqual(3);
  });

  it('cancels the reader when the cumulative cap is exceeded', async () => {
    let cancelled = false;
    const client = { baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {}, get: async () => message } as any;
    const store = { hasStep: () => false, sessionSnapshot: () => null, commitFinalStep: () => true } as any;
    const source = { sourceId: 'src1', capture: () => 1, isValid: () => true } as any;
    const live = new LiveCapture(client, store, source,
      { onSessionChanged: () => {}, onReconcile: () => {} },
      { inactivityMs: 500, maxTransferBytes: 5 });
    vi.stubGlobal('fetch', async () => ({ ok: true, body: sseStream(['event: session.status\ndata: ' + 'x'.repeat(200) + '\n\n'], () => { cancelled = true; }) }));
    live.start();
    await new Promise((resolve) => setTimeout(resolve, 200));
    live.stop();
    vi.unstubAllGlobals();
    expect(cancelled).toBe(true);
  });
});

describe('final-message fallback and dedupe', () => {
  it('paginates cursor.next&limit when the optional single-message route is not found', async () => {
    const routes: string[] = [];
    const client = {
      get: async (route: string) => {
        routes.push(route);
        if (route.includes('/message/m1') && !route.includes('?')) {
          const error = new Error('not found') as Error & { code?: string };
          error.code = 'NOT_FOUND';
          throw error;
        }
        if (route.includes('cursor=')) return { data: [{ id: 'm1', type: 'assistant' }], cursor: { next: null } };
        return { data: [{ id: 'other' }], cursor: { next: 'cursor-2' } };
      }
    } as any;
    const live = new LiveCapture(client, {} as any, {} as any, { onSessionChanged: () => {}, onReconcile: () => {} });
    const found = await (live as any).readFinalMessage('s1', 'm1');
    expect((found as any).id).toBe('m1');
    expect(routes).toHaveLength(3);
    expect(routes[1]).toContain('order=desc&limit=50');
    expect(routes[2]).toContain('cursor=cursor-2&limit=50');
    expect(routes[2]).not.toContain('order=');
  });

  it('does not refetch across generations: dedupe is source/session/message scoped', async () => {
    let reads = 0;
    const client = {
      get: async (route: string) => {
        if (route.includes('/message/m1')) { reads += 1; return message; }
        return { data: [] };
      }
    } as any;
    const store = { hasStep: () => false, sessionSnapshot: () => null, commitFinalStep: () => true } as any;
    const source = { sourceId: 'src1', capture: () => 1, isValid: () => true } as any;
    const live = new LiveCapture(client, store, source, { onSessionChanged: () => {}, onReconcile: () => {} });
    const frame = 'event: session.step.ended\ndata: {"sessionID":"s1","assistantMessageID":"m1"}\n\n';
    await (live as any).handleFrame(frame, 1);
    await (live as any).handleFrame(frame, 2); // generation changed, same source/session/message
    expect(reads).toBe(1);
  });

  it('restarts message-list fallback at 50→10→1 on repeated cap failures', async () => {
    const limits: number[] = [];
    const client = {
      get: async (route: string) => {
        if (route.includes('/message/')) {
          const error = new Error('cap') as Error & { code?: string };
          error.code = 'CAP_EXCEEDED';
          throw error;
        }
        const limit = Number(new URL(route, 'http://127.0.0.1').searchParams.get('limit'));
        limits.push(limit);
        if (limit > 1) {
          const error = new Error('cap') as Error & { code?: string };
          error.code = 'CAP_EXCEEDED';
          throw error;
        }
        return { data: [{ id: 'm1' }], cursor: { next: null } };
      }
    } as any;
    const store = { setSessionHistoryState: () => {} } as any;
    const live = new LiveCapture(client, store, { sourceId: 'src' } as any,
      { onSessionChanged: () => {}, onReconcile: () => {} });
    const found = await (live as any).readFinalMessage('s1', 'm1');
    expect((found as any).id).toBe('m1');
    expect(limits).toEqual([50, 10, 1]);
  });

  it('coalesces concurrent reads within the same generation', async () => {
    let reads = 0;
    let releaseFetch!: (value: unknown) => void;
    const deferred = new Promise<unknown>((resolve) => { releaseFetch = resolve; });
    const client = {
      get: async (route: string) => {
        if (route.includes('/message/m1')) { reads += 1; return deferred; }
        return { data: [] };
      }
    } as any;
    const store = { hasStep: () => false, sessionSnapshot: () => null, commitFinalStep: () => true } as any;
    const source = { sourceId: 'src1', capture: () => 1, isValid: () => true } as any;
    const live = new LiveCapture(client, store, source, { onSessionChanged: () => {}, onReconcile: () => {} });
    const frame = 'event: session.step.ended\ndata: {"sessionID":"s1","assistantMessageID":"m1"}\n\n';
    const first = (live as any).handleFrame(frame, 1);
    const second = (live as any).handleFrame(frame, 1); // same generation: pure coalescing
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(reads).toBe(1);
    releaseFetch(message);
    await Promise.all([first, second]);
    expect(reads).toBe(1);
  });

  it('reruns a stale in-flight read under the current generation and commits exactly once', async () => {
    let generation = 1;
    let reads = 0;
    let commits = 0;
    let releaseStale!: (value: unknown) => void;
    const staleFetch = new Promise<unknown>((resolve) => { releaseStale = resolve; });
    const client = {
      get: async (route: string) => {
        if (!route.includes('/message/m1')) return { data: [] };
        reads += 1;
        return reads === 1 ? staleFetch : message; // generation-2 fetch returns the real message
      }
    } as any;
    const store = {
      hasStep: () => false,
      sessionSnapshot: () => null,
      commitFinalStep: () => { commits += 1; return true; }
    } as any;
    const source = {
      sourceId: 'src1',
      capture: () => generation,
      isValid: (captured: number) => captured === generation
    } as any;
    const live = new LiveCapture(client, store, source, { onSessionChanged: () => {}, onReconcile: () => {} });
    const frame = 'event: session.step.ended\ndata: {"sessionID":"s1","assistantMessageID":"m1"}\n\n';

    const first = (live as any).handleFrame(frame, 1); // generation 1 becomes stale
    generation = 2;
    const second = (live as any).handleFrame(frame, 2);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(reads).toBe(1); // still coalesced, not discarded
    releaseStale(message);
    await Promise.all([first, second]);
    expect(reads).toBe(2); // exactly one generation-2 fetch
    expect(commits).toBe(1); // only the current generation commits
  });
});

describe('real transaction rollback and both generation checks', () => {
  const sessionUpdate: SessionSnapshot = {
    sessionId: 's1', parentId: null, projectId: null, createdAt: 1, activityAt: 5000,
    archived: 0, deleted: 0, historyState: 'recent', indexedCount: 1,
    oldestIndexedAt: 1000, newestIndexedAt: 5000,
    costUsd: 0.03, input: 100, output: 40, reasoning: 10, cacheRead: 30, cacheWrite: 10,
    observedAt: 5000
  };
  const tool: ToolRow = {
    messageId: 'm1',
    toolId: 't1', name: 'Bash', createdAt: 3550, ranAt: 3600, completedAt: 4200,
    status: 'completed', executed: 1, errorType: null, errorStatus: null
  };

  class FailingStore extends Store {
    override upsertSession(): void { throw new Error('forced session write failure'); }
  }

  const assertClean = (store: Store): void => {
    expect(store.hasStep('src1', 's1', 'm1')).toBe(false);
    expect(store.aggregateVersion('s1')).toBe(0);
    expect(store.sessionSnapshot('s1')).toBeNull();
    const tools = store.db.prepare('SELECT COUNT(*) AS c FROM tools WHERE message_id=?').get('m1') as { c: number };
    expect(tools.c).toBe(0);
  };

  it('rolls back step, tools, session metadata and aggregate invalidation on a mid-transaction failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-midrollback-'));
    const failing = new FailingStore(dir);
    try {
      expect(() => failing.commitFinalStep('src1', step, [tool], sessionUpdate, 1, () => 1)).toThrow(/forced session write failure/);
    } finally { failing.close(); }
    const fresh = new Store(dir);
    try { assertClean(fresh); } finally { fresh.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects at both generation checks before committing anything', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-genchecks-'));
    const store = new Store(dir);
    try {
      // First check: generation already stale before BEGIN IMMEDIATE.
      expect(store.commitFinalStep('src1', step, [tool], sessionUpdate, 1, () => 2)).toBe(false);
      // Second check: generation changes between the first check and the transaction.
      let calls = 0;
      expect(store.commitFinalStep('src1', step, [tool], sessionUpdate, 1, () => { calls += 1; return calls === 1 ? 1 : 2; })).toBe(false);
      assertClean(store);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('OpenCodeClient JSON transport', () => {
  const jsonResponse = (body: ReadableStream<Uint8Array>): Response => ({ ok: true, status: 200, body } as unknown as Response);
  const encoder = new TextEncoder();

  it('cancels a stalled reader on inactivity and releases its global slot', async () => {
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    let call = 0;
    vi.stubGlobal('fetch', async () => {
      call += 1;
      return call === 1 ? jsonResponse(stalled) : jsonResponse(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(encoder.encode('{}')); controller.close(); }
      }));
    });
    const client = new OpenCodeClient('http://127.0.0.1:1', 't', { inactivityMs: 60, maxTransferBytes: 1000 });
    await expect(client.get('/api/project')).rejects.toMatchObject({ code: 'JSON_INACTIVITY' });
    expect(cancelled).toBe(true);
    await expect(client.get('/api/project')).resolves.toEqual({});
    vi.unstubAllGlobals();
  });

  it('cancels an oversized reader and still allows a subsequent acquisition', async () => {
    let cancelled = false;
    const big = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode('x'.repeat(200))); },
      cancel() { cancelled = true; }
    });
    vi.stubGlobal('fetch', async () => jsonResponse(big));
    const client = new OpenCodeClient('http://127.0.0.1:1', 't', { inactivityMs: 1000, maxTransferBytes: 10 });
    await expect(client.get('/api/project')).rejects.toMatchObject({ code: 'TRANSFER_CAP_EXCEEDED' });
    expect(cancelled).toBe(true);
    const releaseA = await client.acquireSlot();
    const releaseB = await client.acquireSlot();
    expect(typeof releaseA).toBe('function');
    expect(typeof releaseB).toBe('function');
    releaseA(); releaseB();
    vi.unstubAllGlobals();
  });
});

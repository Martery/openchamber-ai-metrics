import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { LiveCapture, FALLBACK_TYPES, FILTER_TYPES } from '../../src/service/live';
import { Backfill } from '../../src/service/backfill';
import { handleApi } from '../../src/service/api';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); vi.unstubAllGlobals(); });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'oc-recovery-'));
  const store = new Store(dir);
  store.setMeta('source_id', 'default');
  const source = new SourceState(store);
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const client = {
    baseUrl: 'http://127.0.0.1:1', token: 'token',
    acquireSlot: async () => () => {},
    get: async () => ({ data: [] })
  } as any;
  return { dir, store, source, client };
}

describe('Stage 4 recovery', () => {
  it('negotiates down to the minimal event subset on filter rejection', async () => {
    const { client, source, store } = setup();
    const states: string[] = [];
    const live = new LiveCapture(client, store, source,
      { onSessionChanged: () => {}, onReconcile: () => {}, onCaptureState: (s) => states.push(s) },
      { inactivityMs: 120, maxTransferBytes: 1_000_000 });
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (new URL(url).searchParams.getAll('types').length > 20) return { ok: false, status: 400 } as Response;
      return { ok: true, status: 200, body: new ReadableStream() } as unknown as Response;
    });
    live.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    live.stop();
    expect(urls).toHaveLength(2);
    expect((live as any).filterTypes).toEqual(FALLBACK_TYPES);
    expect((live as any).historyOnly).toBe(false);
    expect(states).toContain('catching_up');
  });

  it('enters history-only without subscribing to an unfiltered stream', async () => {
    const { client, source, store } = setup();
    const states: string[] = [];
    const live = new LiveCapture(client, store, source,
      { onSessionChanged: () => {}, onReconcile: () => {}, onCaptureState: (s) => states.push(s) },
      { inactivityMs: 50 });
    let calls = 0;
    // Repeated 400 filter rejection (not 403) drives history-only negotiation.
    vi.stubGlobal('fetch', async () => { calls += 1; return { ok: false, status: 400 } as unknown as Response; });
    live.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    live.stop();
    expect(calls).toBe(2); // full + fallback, never unfiltered
    expect((live as any).historyOnly).toBe(true);
    expect(states).toContain('history_only');
  });

  it('tracks watched leases, safety reconciliation and dirty overflow', () => {
    const { client, source, store } = setup();
    const reconciled: string[] = [];
    const live = new LiveCapture(client, store, source,
      { onSessionChanged: () => {}, onReconcile: (id) => reconciled.push(id) },
      { inactivityMs: 1000 });
    live.watch('ses_watched');
    (live as any).lastSafety.set('ses_watched', 0);
    (live as any).safetyReconciliation();
    expect(reconciled).toContain('ses_watched');
    (live as any).watched.set('ses_expired', Date.now() - 1);
    (live as any).safetyReconciliation();
    expect((live as any).watched.has('ses_expired')).toBe(false);
    for (let i = 0; i < 260; i += 1) (live as any).markDirty(`ses_${i}`);
    expect(live.queueDepth).toBeLessThanOrEqual(256);
    expect(live.resyncSessions.length).toBeGreaterThan(0);
  });

  it('carries extras across resync pages and commits extras-only pages', async () => {
    const { client, source, store } = setup();
    store.setMeta('source_id', source.sourceId);
    const pages: Record<string, unknown> = {
      first: {
        data: [{ id: 'u1', type: 'user', time: { created: 900 }, retry: { attempt: 1, time: 950 } }],
        cursor: { next: 'p2' }
      },
      p2: {
        data: [{ id: 'c1', type: 'compaction', cost: 0.005, tokens: {}, time: { created: 1000, completed: 1100 } }],
        cursor: { next: null }
      }
    };
    (client as any).get = async (route: string) => {
      const url = new URL(route, 'http://127.0.0.1');
      return url.searchParams.get('cursor') ? pages.p2 : pages.first;
    };
    const live = new LiveCapture(client, store, source,
      { onSessionChanged: () => {}, onReconcile: () => {} });
    (live as any).resyncRequired.add('ses_extras');
    const ok = await (live as any).resyncTail('ses_extras', source.capture(), new AbortController().signal);
    expect(ok).toBe(true);
    expect(store.userBoundaries('ses_extras')).toHaveLength(1);
    expect(store.compactionUsage('ses_extras')).toHaveLength(1);
    expect(store.retries('ses_extras')).toHaveLength(1);
    // Compaction is not real activity; the user message at 900 is the activity source.
    expect(store.sessionSnapshot('ses_extras')?.activityAt).toBe(900);
    expect(live.resyncSessions).toHaveLength(0);
  });

  it('automatically retries a failed resync with bounded backoff', async () => {
    const { client, source, store } = setup();
    store.setMeta('source_id', source.sourceId);
    const step = {
      id: 'msg_retry', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
      cost: 0.01, tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 30, write: 10 } },
      time: { created: 1000, firstToken: 1050, streamed: 1200, completed: 1300 }
    };
    let calls = 0;
    (client as any).get = async (route: string) => {
      if (!route.includes('/message?')) return { data: [] };
      calls += 1;
      if (calls === 1) throw new Error('temporary upstream failure');
      return { data: [step], cursor: { next: null } };
    };
    const live = new LiveCapture(client, store, source,
      { onSessionChanged: () => {}, onReconcile: () => {} }, { inactivityMs: 200 });
    live.watch('ses_retry_resync');
    vi.stubGlobal('fetch', async () => ({
      ok: true, status: 200, body: new ReadableStream({ start(c) { c.close(); } })
    } as unknown as Response));
    live.start();
    await new Promise((resolve) => setTimeout(resolve, 900));
    live.stop();
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(store.hasStep(source.sourceId, 'ses_retry_resync', 'msg_retry')).toBe(true);
    expect(live.resyncSessions).toHaveLength(0);
  });

  it('marks an event gap, bumps generation and resyncs watched sessions', async () => {
    const { client, source, store } = setup();
    const reconciled: string[] = [];
    const live = new LiveCapture(client, store, source,
      { onSessionChanged: () => {}, onReconcile: (id) => reconciled.push(id) },
      { inactivityMs: 200 });
    const before = source.generationValue;
    live.watch('ses_watched');
    vi.stubGlobal('fetch', async () => ({
      ok: true, status: 200,
      body: new ReadableStream({ start(c) { c.close(); } })
    } as unknown as Response));
    live.start();
    await new Promise((resolve) => setTimeout(resolve, 120));
    live.stop();
    expect(live.eventGapCount).toBe(1);
    expect(source.generationValue).toBe(before + 1);
    expect(reconciled).toContain('ses_watched');
  });

  it('recovers a missed step on gap resync and walks capture states', async () => {
    const { client, source, store } = setup();
    const states: string[] = [];
    const assistantMessage = {
      id: 'msg_missed', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
      cost: 0.01, tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 30, write: 10 } },
      time: { created: 1000, firstToken: 1050, streamed: 1200, completed: 1300 }
    };
    (client as any).get = async (route: string) => {
      if (route.includes('/message?')) return { data: [assistantMessage], cursor: { next: null } };
      return { data: [] };
    };
    const live = new LiveCapture(client, store, source,
      {
        onSessionChanged: () => {},
        onReconcile: () => {},
        onCaptureState: (s) => states.push(s),
        onFirstCommit: () => states.push('live')
      }, { inactivityMs: 200 });
    live.watch('ses_missed');
    vi.stubGlobal('fetch', async () => ({
      ok: true, status: 200, body: new ReadableStream({ start(c) { c.close(); } })
    } as unknown as Response));
    live.start();
    await new Promise((resolve) => setTimeout(resolve, 150));
    live.stop();
    expect(store.hasStep(source.sourceId, 'ses_missed', 'msg_missed')).toBe(true);
    expect(states).toContain('reconnecting');
    expect(states).toContain('catching_up');
    expect(states.filter((s) => s === 'catching_up').length).toBeGreaterThanOrEqual(1);
  });

  it('applies retention from real activity and checkpoints after clear', () => {
    const { store } = setup();
    const base = {
      parentId: null, projectId: 'p', createdAt: 1, activityAt: Date.now() - 30 * 86_400_000,
      archived: 0, deleted: 0, historyState: 'complete', indexedCount: 1,
      oldestIndexedAt: 1, newestIndexedAt: 1, costUsd: null, input: null, output: null,
      reasoning: null, cacheRead: null, cacheWrite: null, observedAt: null
    };
    store.upsertSession('default', { ...base, sessionId: 'old', metadataObservedAt: Date.now() }, 1, 1);
    store.upsertSession('default', { ...base, sessionId: 'recent', activityAt: Date.now(), metadataObservedAt: Date.now() }, 1, 1);
    const revisionBefore = store.aggregateVersion('global');
    expect(store.applyRetention(7)).toBe(1);
    expect(store.aggregateVersion('global')).toBeGreaterThan(revisionBefore);
    expect(store.sessionSnapshot('old')).toBeNull();
    expect(store.sessionSnapshot('recent')).not.toBeNull();
    const sourceIdBefore = store.getMeta('source_id');
    store.clearAllMetrics();
    store.checkpoint();
    expect(store.sessionSnapshot('recent')).toBeNull();
    expect(store.getMeta('source_id')).toBe(sourceIdBefore); // source identity preserved
  });

  it('does not repopulate a cleared DB from a fetch that was in flight', async () => {
    const { client, source, store } = setup();
    store.setMeta('source_id', source.sourceId);
    let resolveFetch!: (value: unknown) => void;
    const pending = new Promise<unknown>((resolve) => { resolveFetch = resolve; });
    (client as any).get = async () => pending;
    const live = new LiveCapture(client, store, source,
      { onSessionChanged: () => {}, onReconcile: () => {} });
    const generation = source.capture();
    const task = (live as any).fetchAndCommit(generation, 'ses_race', 'msg_race', `${source.sourceId}:ses_race:msg_race`);
    const ctx: any = {
      store, source, live,
      backfill: { cancelAll: () => 0 },
      localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
    };
    const clear = handleApi('POST', '/v1/data/clear', new URLSearchParams(), ctx, { confirmation: 'CLEAR_METRICS' });
    expect(clear.ok).toBe(true);
    resolveFetch({ id: 'msg_race', type: 'assistant', tokens: {}, time: { created: 1 } });
    await task;
    expect(store.allSteps('ses_race')).toHaveLength(0);
  });

  it('retires a running backfill when data is cleared', async () => {
    const { client, source, store } = setup();
    store.setMeta('source_id', source.sourceId);
    const backfill = new Backfill(client, store, source, () => {});
    const settings = { retentionDays: 90, includeArchived: false, backfillLimit: 50 };
    const ctx: any = {
      store, source,
      live: { isRunning: false, stop: () => {}, resetAfterClear: () => {}, watch: () => {} },
      backfill, localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
    };
    const job = backfill.start('ses_clear', 'own', 'full');
    expect(ctx.backfill.cancelAll()).toBeGreaterThan(0);
    const clear = handleApi('POST', '/v1/data/clear', new URLSearchParams(), ctx, { confirmation: 'CLEAR_METRICS' });
    expect(clear.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(store.getJob(job.jobId)?.state).not.toBe('running');
    expect(store.allSteps('ses_clear')).toHaveLength(0);
  });

  it('accepts a live final-step write after clear', async () => {
    const { client, source, store } = setup();
    store.setMeta('source_id', source.sourceId);
    store.clearAllMetrics();
    const message = {
      id: 'msg_after_clear', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
      cost: 0.01, tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 30, write: 10 } },
      time: { created: 1000, firstToken: 1050, streamed: 1200, completed: 1300 }
    };
    (client as any).get = async () => message;
    const live = new LiveCapture(client, store, source,
      { onSessionChanged: () => {}, onReconcile: () => {} });
    live.watch('ses_after');
    await (live as any).fetchAndCommit(source.capture(), 'ses_after', 'msg_after_clear', `${source.sourceId}:ses_after:msg_after_clear`);
    expect(store.hasStep(source.sourceId, 'ses_after', 'msg_after_clear')).toBe(true);
  });
});

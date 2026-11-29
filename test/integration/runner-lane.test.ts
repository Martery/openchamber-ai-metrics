import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { Backfill } from '../../src/service/backfill';
import { handleApi, type ApiContext } from '../../src/service/api';

const SESSION = 'ses_lane';
const row = (id: string) => ({
  id, type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
  cost: 0.01, tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 2, write: 0 } },
  time: { created: 1000, firstToken: 1050, streamed: 1100, completed: 1160 }
});

function setup(pageDelayMs = 0, detailDelayMs = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-lane-'));
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  store.upsertSession('src', {
    sessionId: SESSION, parentId: null, projectId: 'p', createdAt: 1, activityAt: 10,
    archived: 0, deleted: 0, historyState: 'partial', indexedCount: 0,
    oldestIndexedAt: null, newestIndexedAt: null, costUsd: null, input: null, output: null,
    reasoning: null, cacheRead: null, cacheWrite: null, observedAt: null
  }, 1, 1);
  const source = new SourceState(store);
  const client: any = {
    baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {},
    get: async (route: string) => {
      if (route.includes('/message')) {
        if (pageDelayMs) await new Promise((resolve) => setTimeout(resolve, pageDelayMs));
        return { data: [row('m1')], cursor: { next: null, previous: null } };
      }
      if (route.includes(`/api/session/${SESSION}`)) {
        if (detailDelayMs) await new Promise((resolve) => setTimeout(resolve, detailDelayMs));
        return { id: SESSION, parentID: null, projectID: 'p', time: { created: 1, updated: 2 } };
      }
      return { data: [{ id: SESSION, parentID: null, projectID: 'p', time: { created: 1, updated: 2 } }], cursor: { next: null } };
    }
  };
  const backfill = new Backfill(client, store, source, () => {});
  return { dir, store, source, backfill, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

describe('shared runner lane and supersession', () => {
  it('supersedes an in-flight recent run without a later page write', async () => {
    const h = setup(300);
    try {
      const recent = h.backfill.start(SESSION, 'own', 'recent', 'panel-open');
      h.backfill.supersedeRecent(SESSION, 'own');
      const paused = h.backfill.getJob(recent.jobId)!;
      expect(paused.state).toBe('paused');
      expect(paused.errorClass).toBe('SUPERSEDED_BY_FULL');
      await new Promise((resolve) => setTimeout(resolve, 1400));
      expect(h.store.allSteps(SESSION).length).toBe(0); // stale runner committed nothing
      expect(h.store.getChain(SESSION, 'messages:recent')?.cursor ?? null).toBeNull();
    } finally { h.close(); }
  });

  it('API full request supersedes a held in-flight recent run and queues a full job in the same lane', async () => {
    const h = setup(350);
    try {
      const ctx: ApiContext = {
        store: h.store, source: h.source, live: {} as any, backfill: h.backfill,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const recent = handleApi('POST', `/v1/session/${SESSION}/backfill`, new URLSearchParams(), ctx,
        { scope: 'own', mode: 'recent', trigger: 'panel-open' }) as any;
      expect(recent.ok).toBe(true);
      const full = handleApi('POST', `/v1/session/${SESSION}/backfill`, new URLSearchParams(), ctx,
        { scope: 'own', mode: 'full', trigger: 'manual' }) as any;
      expect(full.ok).toBe(true);
      expect(full.data.jobId).not.toBe(recent.data.jobId);
      expect(h.backfill.getJob(recent.data.jobId)?.state).toBe('paused');
      expect(h.backfill.getJob(recent.data.jobId)?.errorClass).toBe('SUPERSEDED_BY_FULL');
      expect(h.backfill.getJob(full.data.jobId)?.mode).toBe('full');
      await new Promise((resolve) => setTimeout(resolve, 1600));
      expect(h.store.allSteps(SESSION).length).toBe(1); // only the full walk committed a page
    } finally { h.close(); }
  });

  it('a superseded discovery response writes no session/progress', async () => {
    const h = setup(0, 300);
    try {
      const ctx: ApiContext = {
        store: h.store, source: h.source, live: {} as any, backfill: h.backfill,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const recent = handleApi('POST', `/v1/session/${SESSION}/backfill`, new URLSearchParams(), ctx,
        { scope: 'own', mode: 'recent', trigger: 'panel-open' }) as any;
      const full = handleApi('POST', `/v1/session/${SESSION}/backfill`, new URLSearchParams(), ctx,
        { scope: 'own', mode: 'full', trigger: 'manual' }) as any;
      expect(full.data.jobId).not.toBe(recent.data.jobId);
      await new Promise((resolve) => setTimeout(resolve, 900));
      const paused = h.backfill.getJob(recent.data.jobId)!;
      expect(paused.errorClass).toBe('SUPERSEDED_BY_FULL');
      // Discovery for the stale runner was still held when supersession happened.
      expect(paused.pagesCommitted).toBe(0);
    } finally { h.close(); }
  });

  it('keeps a running full job unchanged for a recent request', async () => {
    const h = setup(100);
    try {
      const full = h.backfill.start(SESSION, 'own', 'full');
      const recent = h.backfill.start(SESSION, 'own', 'recent', 'panel-open');
      expect(recent.jobId).toBe(full.jobId);
      expect(recent.resumed).toBe(true);
      expect(h.backfill.getJob(full.jobId)?.mode).toBe('full');
      await new Promise((resolve) => setTimeout(resolve, 1200));
    } finally { h.close(); }
  });
});

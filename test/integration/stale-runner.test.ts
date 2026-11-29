import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { OpenCodeError } from '../../src/service/opencode';
import { Backfill } from '../../src/service/backfill';

const ROOT = 'ses_root';
const CHILD = 'ses_child';

function setup(options: { messageError?: string; messageDelayMs?: number; childDelayMs?: number; cycleCursor?: boolean; cycleOnSecondCall?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-stale-'));
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  store.upsertSession('src', {
    sessionId: ROOT, parentId: null, projectId: 'p', createdAt: 1, activityAt: null,
    archived: 0, deleted: 0, historyState: 'partial', indexedCount: 0,
    oldestIndexedAt: null, newestIndexedAt: null, costUsd: null, input: null, output: null,
    reasoning: null, cacheRead: null, cacheWrite: null, observedAt: null
  }, 1, 1);
  const source = new SourceState(store);
  let listingCalls = 0;
  const client: any = {
    baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {},
    get: async (route: string) => {
      if (options.messageDelayMs) await new Promise((resolve) => setTimeout(resolve, options.messageDelayMs));
      if (route.includes('/message')) {
        if (options.messageError) throw new OpenCodeError(options.messageError, options.messageError === 'CAP_EXCEEDED' ? 413 : 403);
        return { data: [], cursor: { next: null, previous: null } };
      }
      if (route.includes(`/api/session/${ROOT}`) || route.includes(`/api/session/${CHILD}`)) {
        const id = route.includes(`/api/session/${CHILD}`) ? CHILD : ROOT;
        return { id, parentID: id === ROOT ? null : ROOT, projectID: 'p', time: { created: 1, updated: 2 } };
      }
      if (route.includes('/api/session?parentID')) {
        const delay = options.cycleOnSecondCall && listingCalls === 0 ? 0 : options.childDelayMs;
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        listingCalls += 1;
        if (options.cycleOnSecondCall) {
          // First page returns the child immediately with a cyclic cursor; the
          // second (held) page reuses it so the cycle check runs after cancel.
          return { data: listingCalls === 1
            ? [{ id: CHILD, parentID: ROOT, projectID: 'p', time: { created: 2, updated: 3 } }] : [],
          cursor: { next: 'cursor-loop', previous: null } };
        }
        const next = options.cycleCursor ? 'cursor-loop' : null;
        return { data: listingCalls === 1 ? [{ id: CHILD, parentID: ROOT, projectID: 'p', time: { created: 2, updated: 3 } }] : [],
          cursor: { next, previous: null } };
      }
      return { data: [], cursor: { next: null } };
    }
  };
  const backfill = new Backfill(client, store, source, () => {});
  return { dir, store, source, backfill,
    getListingCalls: () => listingCalls,
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('stale runner side-effect guards', () => {
  it('the superseding owner deletes the recent chain; the stale cap runner writes nothing', async () => {
    const h = setup({ messageError: 'CAP_EXCEEDED', messageDelayMs: 250 });
    try {
      h.store.saveChain({ sessionId: ROOT, chainId: 'messages:recent', cursor: 'keep', complete: false,
        filtersJson: '{"marker":"keep"}', updatedAt: 1 });
      h.store.setSessionHistoryState('src', ROOT, false);
      const { jobId } = h.backfill.start(ROOT, 'own', 'recent', 'panel-open');
      await wait(30);
      h.backfill.supersedeRecent(ROOT, 'own');
      expect(h.store.getChain(ROOT, 'messages:recent')).toBeNull(); // owner deleted it
      // Re-seed after the owner write: any deletion after this came from the stale runner.
      h.store.saveChain({ sessionId: ROOT, chainId: 'messages:recent', cursor: 'keep', complete: false,
        filtersJson: '{"marker":"keep"}', updatedAt: 2 });
      await wait(400);
      expect(h.backfill.getJob(jobId)?.errorClass).toBe('SUPERSEDED_BY_FULL');
      expect(h.store.getChain(ROOT, 'messages:recent')?.cursor).toBe('keep');
      expect(h.store.sessionSnapshot(ROOT)?.historyState).toBe('partial');
      expect(h.source.readBlocked).toBe(false);
    } finally { h.close(); }
  });

  it('a superseded held permission response cannot set global read-blocked state', async () => {
    const h = setup({ messageError: 'PERMISSION_REQUIRED', messageDelayMs: 250 });
    try {
      const { jobId } = h.backfill.start(ROOT, 'own', 'recent', 'panel-open');
      await wait(30);
      h.backfill.supersedeRecent(ROOT, 'own');
      await wait(400);
      expect(h.backfill.getJob(jobId)?.errorClass).toBe('SUPERSEDED_BY_FULL');
      expect(h.source.readBlocked).toBe(false);
    } finally { h.close(); }
  });

  it('cancelled BFS discovery attempts no membership write after its held response', async () => {
    const h = setup({ childDelayMs: 250 });
    try {
      let discoveryWrites = 0;
      const original = h.store.commitDiscoveryMembership.bind(h.store);
      (h.store as any).commitDiscoveryMembership = (a: any, b: any, c: any, d: any, e: any, f: any) => {
        discoveryWrites += 1;
        return original(a, b, c, d, e, f);
      };
      const { jobId } = h.backfill.start(ROOT, 'tree', 'full');
      await wait(30);
      expect(h.backfill.cancel(ROOT, 'tree')).toBe(true);
      const writesAtCancel = discoveryWrites; // selected-session write only
      await wait(400);
      expect(discoveryWrites).toBe(writesAtCancel); // no attempted child write
      expect(h.store.sessionSnapshot(CHILD)).toBeNull();
      expect(h.backfill.getJob(jobId)?.state).toBe('paused');
    } finally { h.close(); }
  });

  it('post-await cursor-cycle guard writes no history after cancellation between child pages', async () => {
    const h = setup({ childDelayMs: 250, cycleOnSecondCall: true });
    try {
      let historyWrites = 0;
      const original = h.store.setSessionHistoryState.bind(h.store);
      (h.store as any).setSessionHistoryState = (sourceId: string, sessionId: string, complete: boolean) => {
        historyWrites += 1;
        return original(sourceId, sessionId, complete);
      };
      const { jobId } = h.backfill.start(ROOT, 'tree', 'full');
      // First child page returns immediately; wait until it is processed.
      await wait(60);
      expect(h.getListingCalls()).toBe(1);
      expect(h.backfill.cancel(ROOT, 'tree')).toBe(true);
      const writesAtCancel = historyWrites;
      // The second, held page now returns with the repeated cursor; the cycle
      // branch runs after the await and must be guarded by assertLive.
      await wait(500);
      expect(h.getListingCalls()).toBe(2); // cycle branch was reached
      expect(historyWrites).toBe(writesAtCancel); // zero writes after cancellation
      expect(h.backfill.getJob(jobId)?.state).toBe('paused');
    } finally { h.close(); }
  });
});

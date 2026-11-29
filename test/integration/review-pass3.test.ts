import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { Backfill } from '../../src/service/backfill';
import { LiveCapture } from '../../src/service/live';

const SESSION = 'ses_p3';
const message = (id: string, created: number) => ({
  id, type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
  cost: 0.01, tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 2, write: 0 } },
  time: { created, firstToken: created + 40, streamed: created + 180, completed: created + 260 },
  content: []
});

function harness(dir: string) {
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  const source = new SourceState(store);
  return { store, source };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate: () => boolean, timeoutMs = 60000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timeout');
    await wait(50);
  }
}

describe('Pass 3 — cursor and traversal', () => {
  it('stale generation during a 413 leaves every chain intact and fails with STALE_BATCH', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p3-cap-stale-'));
    const { store, source } = harness(dir);
    try {
      store.saveChain({ sessionId: SESSION, chainId: 'messages:full', cursor: 'keep-me',
        filtersJson: '{}', complete: false, updatedAt: Date.now() });
      const client: any = {
        get: async (route: string) => {
          if (route.includes('/message')) {
            source.bump(); // generation changes before the cap error is handled
            throw Object.assign(new Error('cap'), { code: 'CAP_EXCEEDED', status: 413 });
          }
          if (route.includes('/api/session/')) return { id: SESSION, projectID: 'p', time: { created: 1, updated: 10 } };
          return { data: [], cursor: { next: null } };
        }
      };
      const backfill = new Backfill(client, store, source, () => {});
      const { jobId } = backfill.start(SESSION, 'own', 'full');
      await waitFor(() => ['failed', 'completed', 'paused'].includes(backfill.getJob(jobId)?.state ?? ''));
      expect(backfill.getJob(jobId)?.errorClass).toBe('STALE_BATCH');
      expect(store.getChain(SESSION, 'messages:full')?.cursor).toBe('keep-me');
    } finally { await wait(200); store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('a cap invalidation removes only the current directional chain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p3-cap-chain-'));
    const { store, source } = harness(dir);
    try {
      store.saveChain({ sessionId: SESSION, chainId: 'messages:recent', cursor: 'recent-cursor',
        filtersJson: '{}', complete: false, updatedAt: Date.now() });
      let capped = false;
      const client: any = {
        get: async (route: string) => {
          if (route.includes('/message')) {
            if (!capped && route.includes('order=desc')) { capped = true; throw Object.assign(new Error('cap'), { code: 'CAP_EXCEEDED', status: 413 }); }
            return { data: [message('m', 100)], cursor: { next: null } };
          }
          if (route.includes('/api/session/')) return { id: SESSION, projectID: 'p', time: { created: 1, updated: 10 } };
          return { data: [], cursor: { next: null } };
        }
      };
      const backfill = new Backfill(client, store, source, () => {});
      const { jobId } = backfill.start(SESSION, 'own', 'full');
      await waitFor(() => ['completed', 'failed', 'paused'].includes(backfill.getJob(jobId)?.state ?? ''));
      expect(backfill.getJob(jobId)?.state).toBe('completed');
      expect(store.getChain(SESSION, 'messages:recent')?.cursor).toBe('recent-cursor');
    } finally { await wait(200); store.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  it('discovers more than 100 descendant pages without a hard cap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p3-desc-'));
    const { store, source } = harness(dir);
    try {
      const client: any = {
        get: async (route: string) => {
          if (route.includes('/api/session/')) return { id: 'ses_root', parentID: null, projectID: 'p', time: { created: 1, updated: 10 } };
          const url = new URL(route, 'http://127.0.0.1');
          if (url.searchParams.get('parentID') !== 'ses_root') return { data: [], cursor: { next: null } };
          const cursor = url.searchParams.get('cursor');
          const page = cursor ? Number(cursor.replace(/\D/g, '')) : 0;
          const data = Array.from({ length: 5 }, (_, i) => ({
            id: `child_${page}_${i}`, parentID: 'ses_root', projectID: 'p', time: { created: 1, updated: 10 }
          }));
          return { data, cursor: { next: page + 1 >= 150 ? null : `p${page + 1}` } };
        }
      };
      const backfill = new Backfill(client, store, source, () => {});
      const found = await (backfill as any).discover('ses_root', source.capture(),
        (backfill as any).token('probe'), 'probe', 'tree') as Array<{ id: string }>;
      expect(found.length).toBe(1 + 150 * 5);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  it('resyncs more than 200 pages and treats a repeated cursor as incomplete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p3-resync-'));
    const { store, source } = harness(dir);
    try {
      const pages = 250;
      const client: any = {
        get: async (route: string) => {
          const url = new URL(route, 'http://127.0.0.1');
          const cursor = url.searchParams.get('cursor');
          const page = cursor ? Number(cursor.replace(/\D/g, '')) : 0;
          return {
            data: Array.from({ length: 5 }, (_, i) => message(`msg_${page}_${i}`, 1000 + page * 5 + i)),
            cursor: { next: page + 1 >= pages ? null : `p${page + 1}` }
          };
        }
      };
      const live = new LiveCapture(client, store, source, { onSessionChanged: () => {}, onReconcile: () => {} });
      const ok = await (live as any).resyncTail(SESSION, source.capture(), new AbortController().signal);
      expect(ok).toBe(true);
      expect(store.allSteps(SESSION)).toHaveLength(pages * 5);

      let cycleStep = 0;
      const cyclic: any = {
        get: async () => ({
          data: [message(`cycle_msg_${cycleStep++}`, 9000)],
          cursor: { next: 'p1' }
        })
      };
      const cyclicLive = new LiveCapture(cyclic, store, source, { onSessionChanged: () => {}, onReconcile: () => {} });
      const incomplete = await (cyclicLive as any).resyncTail('ses_cycle', source.capture(), new AbortController().signal);
      expect(incomplete).toBe(false);
      expect(cyclicLive.resyncSessions).toContain('ses_cycle');
      live.stop(); cyclicLive.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  it('descendant cursor cycles fail explicitly instead of completing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p3-desc-cycle-'));
    const { store, source } = harness(dir);
    try {
      let seen = false;
      const client: any = {
        get: async (route: string) => {
          if (route.includes('/api/session/')) return { id: 'ses_root', parentID: null, projectID: 'p', time: { created: 1, updated: 10 } };
          seen = true;
          return { data: [{ id: 'c1', parentID: 'ses_root', projectID: 'p', time: { created: 1, updated: 10 } }], cursor: { next: 'p1' } };
        }
      };
      const backfill = new Backfill(client, store, source, () => {});
      await expect((backfill as any).discover('ses_root', source.capture(),
        (backfill as any).token('probe'), 'probe', 'tree')).rejects.toMatchObject({ code: 'CURSOR_CYCLE' });
      expect(seen).toBe(true);
      expect(store.sessionSnapshot('ses_root')?.historyState).not.toBe('complete');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
});

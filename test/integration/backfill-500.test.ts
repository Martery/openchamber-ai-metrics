import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { Backfill } from '../../src/service/backfill';
import type { OpenCodeError } from '../../src/service/opencode';

const SESSION = 'ses_big';
const PAGES = 500;
const ROWS_PER_PAGE = 5;

type Tracker = {
  continuations: number;
  initialRoutes: number;
  orderOnContinuation: number;
  limits: number[];
  requestedIds: string[];
};

function message(id: string, created: number) {
  return {
    id, type: 'assistant', agent: 'build',
    model: { id: 'm', providerID: 'opencode', variant: 'high' },
    cost: 0.01, finish: 'stop',
    tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 30, write: 10 } },
    time: { created, firstToken: created + 40, streamed: created + 180, completed: created + 260 },
    content: []
  };
}

function fakeClient(tracker: Tracker, capLimits: number[] = [], cycleAt: number | null = null): any {
  return {
    get: async (route: string) => {
      const url = new URL(route, 'http://127.0.0.1');
      if (url.pathname === `/api/session/${SESSION}`) {
        return { id: SESSION, projectID: 'p', time: { created: 1, updated: 10 } };
      }
      if (url.pathname === '/api/session') return { data: [], cursor: { next: null, previous: null } };
      if (url.pathname !== `/api/session/${SESSION}/message`) throw new Error(`unexpected route ${route}`);
      const limit = Number(url.searchParams.get('limit') ?? 50);
      tracker.limits.push(limit);
      if (capLimits.includes(limit)) throw Object.assign(new Error('CAP_EXCEEDED'), { code: 'CAP_EXCEEDED', status: 413 }) as OpenCodeError;
      const cursor = url.searchParams.get('cursor');
      if (cursor) {
        tracker.continuations += 1;
        if (url.searchParams.has('order')) tracker.orderOnContinuation += 1;
      } else {
        tracker.initialRoutes += 1;
        expect(url.searchParams.get('order')).toBe('desc'); // initial page is descending only
      }
      const page = cursor ? Number(cursor.replace(/\D/g, '')) : 0;
      const rows = Array.from({ length: ROWS_PER_PAGE }, (_, i) => message(`${SESSION}_msg_${page}_${i}`, 1000 + page * ROWS_PER_PAGE + i));
      tracker.requestedIds.push(...rows.map((row) => row.id));
      const next = page + 1 >= PAGES ? null : (cycleAt !== null && page === cycleAt ? `cursor-${cycleAt - 1}` : `cursor-${page + 1}`);
      return { data: rows, cursor: { next, previous: null } };
    }
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate: () => boolean, timeoutMs = 120000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for backfill');
    await wait(100);
  }
}

describe('Stage 6 500-page backfill integration', () => {
  it(
    'commits 500 pages / 2,500 rows with 499 cursor-only continuations, terminal reconciliation, pause/resume/restart',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'oc-500-'));
      const tracker: Tracker = { continuations: 0, initialRoutes: 0, orderOnContinuation: 0, limits: [], requestedIds: [] };
      let store = new Store(dir);
      store.setMeta('source_id', 'src');
      let source = new SourceState(store);
      let backfill = new Backfill(fakeClient(tracker), store, source, () => {});
      try {
        const { jobId } = backfill.start(SESSION, 'own', 'full');
        // pagesCommitted is written per session, not per page; watch actual rows.
        await waitFor(() => store.allSteps(SESSION).length >= 10);
        expect(backfill.cancel(SESSION, 'own')).toBe(true);
        // Wait for the runner to notice cancellation and persist the page count.
        await waitFor(() => (backfill.getJob(jobId)?.pagesCommitted ?? 0) >= 2);
        const pausedPages = backfill.getJob(jobId)!.pagesCommitted;
        expect(pausedPages).toBeGreaterThanOrEqual(2);
        expect(store.getChain(SESSION, 'messages:full')?.cursor).toBeTruthy();

        // Restart: a fresh Store/Source/Backfill resumes the exact cursor chain.
        store.close();
        store = new Store(dir);
        source = new SourceState(store);
        backfill = new Backfill(fakeClient(tracker), store, source, () => {});
        backfill.start(SESSION, 'own', 'full'); // resumes the paused job on the fresh instance
        await waitFor(() => ['completed', 'failed'].includes(backfill.getJob(jobId)?.state ?? ''), 240000);

        const job = backfill.getJob(jobId)!;
        expect(job.state).toBe('completed');
        expect(job.errorClass).toBeNull();
        expect(job.pagesCommitted).toBe(PAGES); // 5 pre-pause + 495 resumed, no double-count
        expect(store.allSteps(SESSION)).toHaveLength(PAGES * ROWS_PER_PAGE);
        expect(store.sessionSnapshot(SESSION)?.indexedCount).toBe(PAGES * ROWS_PER_PAGE);
        expect(store.sessionSnapshot(SESSION)?.historyState).toBe('complete');
        expect(store.getChain(SESSION, 'messages:full')).toMatchObject({ cursor: null });
        expect(Number(store.getChain(SESSION, 'messages:full')?.complete)).toBe(1);
        expect(tracker.continuations).toBe(PAGES - 1);
        expect(tracker.initialRoutes).toBe(2); // original start + post-restart tail reconciliation
        expect(tracker.orderOnContinuation).toBe(0);
        expect(new Set(tracker.requestedIds).size).toBe(PAGES * ROWS_PER_PAGE); // tail re-read is deduplicated
      } finally { await wait(300); store.close(); rmSync(dir, { recursive: true, force: true }); }
    },
    300000
  );

  it('degrades cap errors 50 → 10 → 1 and completes a valid chain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-413-'));
    const tracker: Tracker = { continuations: 0, initialRoutes: 0, orderOnContinuation: 0, limits: [], requestedIds: [] };
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    const source = new SourceState(store);
    const backfill = new Backfill(fakeClient(tracker, [50, 10]), store, source, () => {});
    try {
      const { jobId } = backfill.start(SESSION, 'own', 'full');
      await waitFor(() => backfill.getJob(jobId)?.state === 'completed');
      expect(tracker.limits[0]).toBe(50);
      expect(tracker.limits[1]).toBe(10);
      expect(tracker.limits[2]).toBe(1);
      expect(store.allSteps(SESSION)).toHaveLength(PAGES * ROWS_PER_PAGE);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 180000);

  it('resets cycle detection when a 413 restarts the chain at a new page size', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cap-cycle-'));
    const tracker: Tracker = { continuations: 0, initialRoutes: 0, orderOnContinuation: 0, limits: [], requestedIds: [] };
    let currentLimit = 0;
    let atCurrentLimit = 0;
    const client: any = {
      get: async (route: string) => {
        const url = new URL(route, 'http://127.0.0.1');
        if (url.pathname === `/api/session/${SESSION}`) return { id: SESSION, projectID: 'p', time: { created: 1, updated: 10 } };
        if (url.pathname === '/api/session') return { data: [], cursor: { next: null, previous: null } };
        const limit = Number(url.searchParams.get('limit') ?? 50);
        tracker.limits.push(limit);
        if (limit !== currentLimit) { currentLimit = limit; atCurrentLimit = 0; }
        const cursor = url.searchParams.get('cursor');
        if (cursor) { tracker.continuations += 1; atCurrentLimit += 1; } else tracker.initialRoutes += 1;
        // Cap errors after continuations, at two different page sizes.
        if ((limit === 50 && atCurrentLimit === 3) || (limit === 10 && atCurrentLimit === 2)) {
          throw Object.assign(new Error('CAP_EXCEEDED'), { code: 'CAP_EXCEEDED', status: 413 });
        }
        const page = cursor ? Number(cursor.replace(/\D/g, '')) : 0; // restarts reuse cursor-1, cursor-2...
        const rows = Array.from({ length: ROWS_PER_PAGE }, (_, i) => message(`${SESSION}_msg_${page}_${i}`, 1000 + page * ROWS_PER_PAGE + i));
        const next = page + 1 >= 12 ? null : `cursor-${page + 1}`;
        return { data: rows, cursor: { next, previous: null } };
      }
    };
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    const source = new SourceState(store);
    const backfill = new Backfill(client, store, source, () => {});
    try {
      const { jobId } = backfill.start(SESSION, 'own', 'full');
      await waitFor(() => ['completed', 'failed', 'paused'].includes(backfill.getJob(jobId)?.state ?? ''));
      const job = backfill.getJob(jobId)!;
      expect(job.state).toBe('completed');
      expect(job.errorClass).toBeNull();
      expect(tracker.limits[0]).toBe(50);
      expect(tracker.limits).toContain(10); // cap after continuation lowered the page size
      expect(tracker.limits).toContain(1); // second cap lowered it again
      expect(store.allSteps(SESSION).length).toBeGreaterThan(0);
    } finally { await wait(300); store.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  it('stops safely on a repeated cursor instead of looping forever', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cycle-'));
    const tracker: Tracker = { continuations: 0, initialRoutes: 0, orderOnContinuation: 0, limits: [], requestedIds: [] };
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    const source = new SourceState(store);
    const backfill = new Backfill(fakeClient(tracker, [], 3), store, source, () => {});
    try {
      const { jobId } = backfill.start(SESSION, 'own', 'full');
      await waitFor(() => ['completed', 'failed'].includes(backfill.getJob(jobId)?.state ?? ''));
      expect(backfill.getJob(jobId)?.state).toBe('failed');
      expect(backfill.getJob(jobId)?.errorClass).toBe('CURSOR_CYCLE');
      expect(store.allSteps(SESSION)).toHaveLength(4 * ROWS_PER_PAGE); // committed rows preserved
      expect(store.getChain(SESSION, 'messages:full')).toMatchObject({ cursor: null });
      expect(Number(store.getChain(SESSION, 'messages:full')?.complete)).toBe(0);
      expect(store.sessionSnapshot(SESSION)?.historyState).not.toBe('complete');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
});

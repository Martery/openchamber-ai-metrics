import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { Backfill } from '../../src/service/backfill';
import type { JobDTO } from '../../src/shared/contracts';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const row = (id: string) => ({
  id, type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
  cost: 0.01, tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 2, write: 0 } },
  time: { created: 1000, firstToken: 1050, streamed: 1100, completed: 1160 }
});

type Harness = ReturnType<typeof harness>;

function harness(
  parents: Record<string, string | null>,
  opts: { notFound?: string[]; errorBySession?: Record<string, string>; delayMs?: number; gate?: boolean } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-p2-'));
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 50 });
  const source = new SourceState(store);
  const listReads: string[] = [];
  const detailReads: string[] = [];
  const messageReads: string[] = [];
  let releaseGate: (() => void) | null = null;
  const gate = opts.gate ? new Promise<void>((r) => { releaseGate = r; }) : null;
  const client: any = {
    baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {},
    get: async (route: string) => {
      const url = new URL(route, 'http://127.0.0.1');
      if (url.pathname === '/api/session') {
        const parent = url.searchParams.get('parentID') ?? 'null';
        listReads.push(parent);
        const data = Object.entries(parents)
          .filter(([, p]) => (p ?? 'null') === parent)
          .map(([id, p]) => ({ id, parentID: p, projectID: 'p', time: { created: 1, updated: 2 } }));
        return { data, cursor: { next: null, previous: null } };
      }
      const detail = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
      if (detail) {
        const id = decodeURIComponent(detail[1]);
        detailReads.push(id);
        const forced = opts.errorBySession?.[id];
        if (forced) throw Object.assign(new Error(forced), { code: forced });
        if (opts.notFound?.includes(id) || !(id in parents)) {
          throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
        }
        return { id, parentID: parents[id] ?? null, projectID: 'p', time: { created: 1, updated: 2 } };
      }
      const message = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
      if (message) {
        const id = decodeURIComponent(message[1]);
        messageReads.push(id);
        if (gate && messageReads.length === 1) await gate;
        if (opts.delayMs) await wait(opts.delayMs);
        return { data: [row(`${id}-m1`)], cursor: { next: null, previous: null } };
      }
      return { data: [], cursor: { next: null, previous: null } };
    }
  };
  const backfill = new Backfill(client, store, source, () => {});
  return {
    dir, store, source, client, backfill, listReads, detailReads, messageReads,
    release: () => releaseGate?.(),
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); }
  };
}

async function terminal(h: Harness, jobId: string, ms = 12000): Promise<JobDTO> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    const job = h.backfill.getJob(jobId);
    if (job && ['completed', 'failed', 'paused'].includes(job.state)) return job;
    await wait(25);
  }
  throw new Error(`job ${jobId} did not terminate`);
}

describe('Pass 2 — checkpoints, scheduling, ancestor errors, BFS root', () => {
  it('HG-2: own and tree pause/resume rebuild checkpoints after new descendants', async () => {
    for (const scope of ['own', 'tree'] as const) {
      const parents: Record<string, string | null> = scope === 'own'
        ? { sel: null, d1: 'sel' }
        : { root: null, sel: 'root', c1: 'sel', c2: 'sel' };
      const h = harness(parents, { delayMs: 100 });
      try {
        const first = h.backfill.start('sel', scope, 'full');
        await wait(130);
        expect(h.backfill.cancel('sel', scope)).toBe(true);
        expect((await terminal(h, first.jobId)).state).toBe('paused');
        expect(h.backfill.getJob(first.jobId)!.sessionsCompleted)
          .toBeLessThan(h.backfill.getJob(first.jobId)!.sessionsTotal);

        if (scope === 'own') parents.d2 = 'sel';
        else parents.c3 = 'sel';
        const resumed = h.backfill.start('sel', scope, 'full');
        expect(resumed.jobId).toBe(first.jobId);
        expect(resumed.resumed).toBe(true);
        const job = await terminal(h, resumed.jobId);
        expect(job.state).toBe('completed');
        expect(job.sessionsTotal).toBe(scope === 'own' ? 1 : 5);
        expect(job.sessionsCompleted).toBe(job.sessionsTotal); // no replayed persisted count
      } finally { h.close(); }
    }
  }, 40000);

  it('HG-3: duplicate starts coalesce and a paused job never auto-retries', async () => {
    const h = harness({ sel: null }, { gate: true });
    try {
      const first = h.backfill.start('sel', 'own', 'full');
      await wait(60);
      const duplicate = h.backfill.start('sel', 'own', 'full');
      expect(duplicate.jobId).toBe(first.jobId);
      expect(duplicate.resumed).toBe(true);
      expect(h.store.getJobsForSession('sel', 'own')).toHaveLength(1);
      expect(h.messageReads).toHaveLength(1); // no second runner issued reads
      expect(h.backfill.getJob(first.jobId)?.state).toBe('running');

      expect(h.backfill.cancel('sel', 'own')).toBe(true);
      h.release(); // let the held stale runner observe invalidation and exit
      expect((await terminal(h, first.jobId)).state).toBe('paused');
      const readsAtPause = h.messageReads.length;
      await wait(400);
      expect(h.messageReads).toHaveLength(readsAtPause); // no automatic retry / extra reads
      expect(h.backfill.getJob(first.jobId)?.state).toBe('paused');

      // Explicit resume queues exactly one fresh runner and completes.
      const resumed = h.backfill.start('sel', 'own', 'full');
      expect(resumed.jobId).toBe(first.jobId);
      expect((await terminal(h, resumed.jobId)).state).toBe('completed');
    } finally { h.close(); }
  }, 20000);

  for (const scope of ['own', 'tree'] as const) {
    it(`HG-4: selected-session 404 stays terminal for ${scope}`, async () => {
      const h = harness({ sel: null }, { notFound: ['sel'] });
      try {
        const { jobId } = h.backfill.start('sel', scope, 'full');
        const job = await terminal(h, jobId, 5000);
        expect(job.state).toBe('failed');
        expect(job.errorClass).toBe('NOT_FOUND');
        expect(job.finishedAt).not.toBeNull();
        expect(h.store.sessionSnapshot('sel')).toBeNull(); // no row created
      } finally { h.close(); }
    });

    const structuralExpectation = (job: JobDTO, session: string, errorClass: string, h: Harness) => {
      expect(h.store.allSteps(session).length).toBeGreaterThan(0); // rows retained
      if (scope === 'tree') {
        expect(job.state).toBe('paused');
        expect(job.errorClass).toBe(errorClass);
        expect(job.finishedAt).toBeNull();
        expect(h.store.sessionSnapshot(session)?.historyState).toBe('partial');
      } else {
        // Own scope keeps backfilling the requested session in the same mode.
        expect(job.state).toBe('completed');
        expect(job.errorClass).toBeNull();
        expect(job.finishedAt).not.toBeNull();
        expect(h.store.sessionSnapshot(session)?.historyState).toBe('complete');
      }
    };

    it(`HG-4: ancestor 404 is structural for tree, transparent for ${scope}`, async () => {
      const h = harness({ sel: 'missing' }, { notFound: ['missing'] });
      try {
        const { jobId } = h.backfill.start('sel', scope, 'full');
        structuralExpectation(await terminal(h, jobId, 5000), 'sel', 'PARENT_UNAVAILABLE', h);
      } finally { h.close(); }
    });

    it(`HG-4: ancestor cycle is structural for tree, transparent for ${scope}`, async () => {
      const h = harness({ sel: 'a', a: 'sel' });
      try {
        const { jobId } = h.backfill.start('sel', scope, 'full');
        structuralExpectation(await terminal(h, jobId, 5000), 'sel', 'PARENT_CYCLE', h);
      } finally { h.close(); }
    });

    it(`HG-4: ancestor depth >64 is structural for tree, transparent for ${scope}`, async () => {
      const parents: Record<string, string | null> = {};
      for (let i = 0; i <= 66; i += 1) parents[`s${i}`] = i < 66 ? `s${i + 1}` : null;
      const h = harness(parents);
      (h.backfill as any).PAGE_YIELD_MS = 0;
      try {
        const { jobId } = h.backfill.start('s0', scope, 'full');
        structuralExpectation(await terminal(h, jobId, 8000), 's0', 'DEPTH_LIMIT', h);
      } finally { h.close(); }
    });
  }

  it('paused recent resumes preserve one-page chains, page counts and member checkpoints', async () => {
    for (const scope of ['own', 'tree'] as const) {
      const parents: Record<string, string | null> = scope === 'own'
        ? { sel: null }
        : { root: null, sel: 'root', c1: 'sel', c2: 'sel' };
      const h = harness(parents, { gate: true });
      (h.backfill as any).PAGE_YIELD_MS = 500; // widen the window after chains are written
      try {
        const first = h.backfill.start('sel', scope, 'recent', 'panel-open');
        const opened = Date.now();
        while (h.messageReads.length === 0 && Date.now() - opened < 3000) await wait(10);
        expect(h.messageReads).toHaveLength(1); // gated first page
        h.release();
        const ids = Object.keys(parents);
        const deadline = Date.now() + 3000;
        const chainsReady = () => ids.every((id) => h.store.getChain(id, 'messages:recent')?.complete === 1);
        while (!chainsReady() && Date.now() < deadline) await wait(10);
        expect(chainsReady()).toBe(true);

        const readsBeforePause = h.messageReads.length;
        const pagesBeforePause = h.backfill.getJob(first.jobId)!.pagesCommitted;
        expect(h.backfill.cancel('sel', scope)).toBe(true);
        expect((await terminal(h, first.jobId)).state).toBe('paused');
        expect(h.messageReads).toHaveLength(readsBeforePause);
        // The paused resume must not delete the valid chains.
        for (const id of ids) expect(h.store.getChain(id, 'messages:recent')?.complete).toBe(1);

        const resumed = h.backfill.start('sel', scope, 'recent', 'manual');
        expect(resumed.jobId).toBe(first.jobId);
        const job = await terminal(h, resumed.jobId);
        expect(job.state).toBe('completed');
        expect(job.pagesCommitted).toBe(pagesBeforePause); // no replayed page
        expect(job.sessionsCompleted).toBe(job.sessionsTotal);
        expect(h.messageReads).toHaveLength(readsBeforePause); // complete recent members skipped
      } finally { h.close(); }
    }
  }, 30000);

  for (const code of ['PERMISSION_REQUIRED', 'NETWORK_ERROR', 'INVALID_RESPONSE', 'JSON_INACTIVITY']) {
    it(`HG-4: ancestor ${code} stays terminal, never PARENT_UNAVAILABLE`, async () => {
      for (const scope of ['own', 'tree'] as const) {
        const h = harness({ sel: 'blocked' }, { errorBySession: { blocked: code } });
        try {
          const { jobId } = h.backfill.start('sel', scope, 'full');
          const job = await terminal(h, jobId, 5000);
          expect(job.state).toBe('failed');
          expect(job.errorClass).toBe(code);
          expect(job.finishedAt).not.toBeNull();
          // Discovery committed the selected session, but no member backfill ran.
          expect(h.store.allSteps('sel').length).toBe(0);
        } finally { h.close(); }
      }
    });
  }

  it('HG-6: BFS uses root-relative depths from the highest root, no ancestor rescan', async () => {
    const parents: Record<string, string | null> = { r2: null, r1: 'r2', sel: 'r1' };
    for (let i = 1; i <= 65; i += 1) parents[`d${i}`] = i === 1 ? 'sel' : `d${i - 1}`;
    const h = harness(parents);
    (h.backfill as any).PAGE_YIELD_MS = 0;
    try {
      const { jobId } = h.backfill.start('sel', 'tree', 'full');
      const job = await terminal(h, jobId, 15000);
      expect(job.state).toBe('paused');
      expect(job.errorClass).toBe('DEPTH_LIMIT');
      // Tree runs discover twice (initial + descendant re-check); each node is
      // listed exactly twice, never rescanned from every ancestor.
      expect(new Set(h.listReads).size).toBe(h.listReads.length / 2);
      expect(h.detailReads).toEqual(['sel', 'r1', 'r2', 'sel', 'r1', 'r2']);
      // True root depths: d1 is depth 3, so d62 (depth 64) is the guard boundary;
      // the old ancestor-relative BFS would also have discovered d63.
      expect(h.store.sessionSnapshot('d62')).not.toBeNull();
      expect(h.store.sessionSnapshot('d63')).toBeNull();
    } finally { h.close(); }
  }, 25000);
});

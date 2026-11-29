import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { Backfill } from '../../src/service/backfill';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const row = (id: string) => ({
  id, type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
  cost: 0.01, tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 2, write: 0 } },
  time: { created: 1000, firstToken: 1050, streamed: 1100, completed: 1160 }
});
const PARENTS: Record<string, string | null> = { root: null, sel: 'root', c1: 'sel', c2: 'sel' };
const MEMBERS = Object.keys(PARENTS);

function harness(delayMs = 0, lateChild?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-p3-tree-recent-'));
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 50 });
  const source = new SourceState(store);
  const messageReads: string[] = [];
  const listCounts = new Map<string, number>();
  const client: any = {
    baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {},
    get: async (route: string) => {
      const url = new URL(route, 'http://127.0.0.1');
      if (url.pathname === '/api/session') {
        const parent = url.searchParams.get('parentID') ?? 'null';
        const seen = listCounts.get(parent) ?? 0;
        listCounts.set(parent, seen + 1);
        const data = Object.entries(PARENTS)
          .filter(([, p]) => (p ?? 'null') === parent)
          .map(([id, p]) => ({ id, parentID: p, projectID: 'p', time: { created: 1, updated: 2 } }));
        if (lateChild && parent === 'sel' && seen > 0) {
          data.push({ id: lateChild, parentID: 'sel', projectID: 'p', time: { created: 1, updated: 2 } });
        }
        return { data, cursor: { next: null, previous: null } };
      }
      const detail = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
      if (detail) {
        const id = decodeURIComponent(detail[1]);
        return { id, parentID: PARENTS[id] ?? null, projectID: 'p', time: { created: 1, updated: 2 } };
      }
      const message = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
      if (message) {
        const id = decodeURIComponent(message[1]);
        messageReads.push(id);
        if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return { data: [row(`${id}-m1`)], cursor: { next: null, previous: null } };
      }
      return { data: [], cursor: { next: null, previous: null } };
    }
  };
  const backfill = new Backfill(client, store, source, () => {});
  return { dir, store, source, client, backfill, messageReads,
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function seedPrior(h: ReturnType<typeof harness>, state: 'completed' | 'failed', ownerId = `recent-${state}`) {
  h.store.saveJob({ jobId: `recent-${state}`, sessionId: 'sel', scope: 'tree', mode: 'recent',
    state, trigger: 'panel-open', currentSession: null, pagesCommitted: MEMBERS.length,
    sessionsTotal: MEMBERS.length, sessionsCompleted: MEMBERS.length, errorClass: null,
    startedAt: 1, finishedAt: state === 'completed' ? 2 : null, updatedAt: 1 });
  for (const id of MEMBERS) {
    h.store.saveChain({ sessionId: id, chainId: 'messages:recent', cursor: null, complete: true,
      filtersJson: JSON.stringify({ recentOnePage: true, sourceGeneration: h.source.capture(),
        recentOwner: `${ownerId}:1` }), updatedAt: 1 });
  }
}

async function waitForJob(backfill: Backfill, jobId: string, ms = 15000) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    const job = backfill.getJob(jobId);
    if (job && ['completed', 'failed', 'paused'].includes(job.state)) return job;
    await wait(25);
  }
  throw new Error(`timeout waiting for ${jobId}`);
}

function nonceOf(h: ReturnType<typeof harness>, jobId: string): string {
  const entry = h.store.getChain('sel', `recent-attempt:${jobId}`);
  if (entry) return JSON.parse(entry.filtersJson).nonce;
  const chain = h.store.getChain('sel', 'messages:recent');
  if (!chain) return '';
  try { return String(JSON.parse(chain.filtersJson).recentOwner ?? '').slice(jobId.length + 1); }
  catch { return ''; }
}

function ownerOf(h: ReturnType<typeof harness>, id: string): string | null {
  const chain = h.store.getChain(id, 'messages:recent');
  if (!chain) return null;
  try { return String(JSON.parse(chain.filtersJson).recentOwner ?? ''); } catch { return null; }
}

function ownedMembers(h: ReturnType<typeof harness>, jobId: string): string[] {
  const owner = `${jobId}:${nonceOf(h, jobId)}`;
  return MEMBERS.filter((id) => {
    const chain = h.store.getChain(id, 'messages:recent');
    if (!chain || Number(chain.complete) !== 1) return false;
    return ownerOf(h, id) === owner;
  });
}

describe('Pass 3 — tree-recent member resets', () => {
  for (const [state, trigger] of [['completed', 'manual'], ['failed', 'panel-open']] as const) {
    it(`a ${state} tree-recent followed by a new ${trigger} attempt refetches every member once`, async () => {
      const h = harness();
      try {
        seedPrior(h, state);
        const next = h.backfill.start('sel', 'tree', 'recent', trigger);
        expect(next.jobId).not.toBe(`recent-${state}`);
        expect(next.resumed).toBe(false);
        let job;
        const end = Date.now() + 8000;
        while (Date.now() < end) {
          job = h.backfill.getJob(next.jobId);
          if (job && ['completed', 'failed', 'paused'].includes(job.state)) break;
          await wait(25);
        }
        expect(job?.state).toBe('completed');
        expect(job?.sessionsTotal).toBe(MEMBERS.length);
        expect(job?.sessionsCompleted).toBe(job?.sessionsTotal);
        const counts = new Map<string, number>();
        for (const id of h.messageReads) counts.set(id, (counts.get(id) ?? 0) + 1);
        for (const id of MEMBERS) expect(counts.get(id), id).toBe(1);
        expect(h.messageReads).toHaveLength(MEMBERS.length);
      } finally { h.close(); }
    });
  }

  it('an ordinary paused tree-recent resume still skips complete member chains', async () => {
    const h = harness();
    try {
      seedPrior(h, 'completed', 'recent-paused');
      // Keep a paused job in the lane with complete chains, then resume it.
      h.store.saveJob({ jobId: 'recent-paused', sessionId: 'sel', scope: 'tree', mode: 'recent',
        state: 'paused', trigger: 'panel-open', currentSession: null, pagesCommitted: MEMBERS.length,
        sessionsTotal: MEMBERS.length, sessionsCompleted: MEMBERS.length, errorClass: null,
        startedAt: 1, finishedAt: null, updatedAt: 2 });
      const resumed = h.backfill.start('sel', 'tree', 'recent', 'panel-open');
      expect(resumed.jobId).toBe('recent-paused');
      expect(resumed.resumed).toBe(true);
      let job;
      const end = Date.now() + 8000;
      while (Date.now() < end) {
        job = h.backfill.getJob(resumed.jobId);
        if (job && ['completed', 'failed', 'paused'].includes(job.state)) break;
        await wait(25);
      }
      expect(job?.state).toBe('completed');
      expect(h.messageReads).toHaveLength(0); // preserved chains skipped
    } finally { h.close(); }
  });

  it('tree supersession then a recent resume refetches every member once', async () => {
    const h = harness(200);
    try {
      const recent = h.backfill.start('sel', 'tree', 'recent', 'manual');
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (ownedMembers(h, recent.jobId).length >= 2) break;
        await wait(20);
      }
      expect(ownedMembers(h, recent.jobId).length).toBeGreaterThan(0);
      const nonceBefore = nonceOf(h, recent.jobId);
      const startedBefore = Number(h.store.getJob(recent.jobId)?.started_at ?? 0);
      expect(startedBefore).toBeGreaterThan(0);

      const full = h.backfill.start('sel', 'tree', 'full');
      expect(h.backfill.getJob(recent.jobId)?.errorClass).toBe('SUPERSEDED_BY_FULL');
      await waitForJob(h.backfill, full.jobId);

      const before = h.messageReads.length;
      const resumed = h.backfill.start('sel', 'tree', 'recent', 'manual');
      expect(resumed.jobId).toBe(recent.jobId);
      expect(Number(h.store.getJob(recent.jobId)?.started_at)).toBe(startedBefore); // unchanged
      expect(nonceOf(h, recent.jobId)).not.toBe(nonceBefore); // owner rotated
      expect((await waitForJob(h.backfill, resumed.jobId)).state).toBe('completed');
      const counts = new Map<string, number>();
      for (const id of h.messageReads.slice(before)) counts.set(id, (counts.get(id) ?? 0) + 1);
      for (const id of MEMBERS) expect(counts.get(id), id).toBe(1); // no pre-supersession preservation
      for (const id of MEMBERS) {
        expect(ownerOf(h, id)).toBe(`${recent.jobId}:${nonceOf(h, recent.jobId)}`);
      }
    } finally { h.close(); }
  }, 25000);

  it('queued cancel then resume refetches every member once', async () => {
    const h = harness();
    try {
      const first = h.backfill.start('sel', 'tree', 'recent', 'panel-open');
      expect(h.backfill.cancel('sel', 'tree')).toBe(true);
      expect(h.backfill.getJob(first.jobId)?.state).toBe('paused');
      expect(h.messageReads).toHaveLength(0); // cancelled before any run
      for (const id of MEMBERS) {
        h.store.saveChain({ sessionId: id, chainId: 'messages:recent', cursor: null, complete: true,
          filtersJson: JSON.stringify({ recentOnePage: true, sourceGeneration: h.source.capture(),
            recentOwner: 'foreign:1' }), updatedAt: 1 });
      }
      const before = h.messageReads.length;
      const resumed = h.backfill.start('sel', 'tree', 'recent', 'panel-open');
      expect(resumed.jobId).toBe(first.jobId);
      expect((await waitForJob(h.backfill, resumed.jobId)).state).toBe('completed');
      const counts = new Map<string, number>();
      for (const id of h.messageReads.slice(before)) counts.set(id, (counts.get(id) ?? 0) + 1);
      for (const id of MEMBERS) expect(counts.get(id), id).toBe(1);
      await wait(250); // let the cancelled first runner release before closing
    } finally { h.close(); }
  });

  it('restart during a fresh tree-recent preserves only owned chains and refetches the rest', async () => {
    const h = harness(200);
    try {
      const first = h.backfill.start('sel', 'tree', 'recent', 'manual');
      const deadline = Date.now() + 5000;
      let owned: string[] = [];
      while (Date.now() < deadline) {
        owned = ownedMembers(h, first.jobId);
        if (owned.length >= 2) break;
        await wait(20);
      }
      expect(Number(h.store.getJob(first.jobId)?.started_at)).toBeGreaterThan(0);
      expect(owned.length).toBeGreaterThan(0);
      expect(owned.length).toBeLessThan(MEMBERS.length);
      expect(h.backfill.cancel('sel', 'tree')).toBe(true);
      await waitForJob(h.backfill, first.jobId);

      // Simulate a service restart: the active queued job is picked up by a
      // fresh Backfill with the same durable store and stable startedAt.
      const prior = h.backfill.getJob(first.jobId)!;
      h.store.saveJob({ ...prior, state: 'queued' });
      const restarted = new Backfill(h.client, h.store, h.source, () => {});
      const before = h.messageReads.length;
      restarted.resumeOnStartup();
      expect((await waitForJob(restarted, first.jobId)).state).toBe('completed');
      const counts = new Map<string, number>();
      for (const id of h.messageReads.slice(before)) counts.set(id, (counts.get(id) ?? 0) + 1);
      for (const id of MEMBERS) {
        expect(counts.get(id) ?? 0, id).toBe(owned.includes(id) ? 0 : 1);
      }
    } finally { h.close(); }
  }, 25000);

  it('a newly discovered descendant with a foreign recentOwner is refetched exactly once', async () => {
    const late = 'late_child';
    const h = harness(0, late);
    try {
      h.store.saveChain({ sessionId: late, chainId: 'messages:recent', cursor: null, complete: true,
        filtersJson: JSON.stringify({ recentOnePage: true, sourceGeneration: h.source.capture(),
          recentOwner: 'foreign:1' }), updatedAt: 1 });
      expect(ownerOf(h, late)).toBe('foreign:1');
      const { jobId } = h.backfill.start('sel', 'tree', 'recent', 'manual');
      // The late descendant appears in the second discovery pass, so the job
      // pauses for changed descendants — but the member was still refetched.
      expect((await waitForJob(h.backfill, jobId)).state).toBe('paused');
      expect(h.messageReads.filter((id) => id === late)).toHaveLength(1);
      expect(ownerOf(h, late)).toBe(`${jobId}:${nonceOf(h, jobId)}`);
      await wait(250); // let the paused runner fully release before closing
    } finally { h.close(); }
  });
});

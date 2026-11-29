import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { OpenCodeClient } from '../../src/service/opencode';
import { Backfill } from '../../src/service/backfill';
import { handleApi, type ApiContext } from '../../src/service/api';
import type { SummaryDTO } from '../../src/shared/contracts';

const fixture = JSON.parse(readFileSync(join(process.cwd(), 'spike/fixtures/desc-messages.json'), 'utf8')) as {
  pages: Array<{ ids: string[]; times?: number[] }>;
};
const REAL_IDS: string[] = fixture.pages.slice(0, 3).flatMap((p) => p.ids).slice(0, 8);
const ROOT = 'ses_root', CHILD_A = 'ses_child_a', CHILD_B = 'ses_child_b';
const sessions = [
  { id: ROOT, parentID: null, projectID: 'proj', time: { created: 1000, updated: 5000 } },
  { id: CHILD_A, parentID: ROOT, projectID: 'proj', time: { created: 1100, updated: 4000 } },
  { id: CHILD_B, parentID: ROOT, projectID: 'proj', time: { created: 1200, updated: 3000 } }
];

type Setup = {
  server: http.Server; base: string; dir: string; store: Store; source: SourceState;
  client: OpenCodeClient; backfill: Backfill; routes: string[]; close: () => void;
};

type SetupOptions = {
  idsBySession?: Record<string, string[]>;
  status413ForLimit?: number;
  bumpAfterFirstPage?: (source: SourceState) => void;
  delayMs?: number;
  bumpOnTail?: (source: SourceState) => void;
  unstableTail?: boolean;
  childCounts?: number[];
  duplicateOnce?: boolean;
  userOnly?: boolean;
  reparentAfterFirst?: Record<string, string>;
  reparentInListAfterFirst?: Record<string, string>;
  newChildAfterFirstDiscover?: boolean;
};

function setup(options: SetupOptions = {}): Setup {
  const dir = mkdtempSync(join(tmpdir(), 'oc-stage2-'));
  const store = new Store(dir);
  const source = new SourceState(store);
  const baseClient = new OpenCodeClient('http://127.0.0.1:1', 'token');
  void baseClient;
  const client = new OpenCodeClient('http://127.0.0.1:1', 'token');
  const routes: string[] = [];
  let bumped = false;
  let orderPageCount = 0;
  let duplicateCount = 0;
  const listCounts = new Map<string, number>();
  const detailCounts = new Map<string, number>();
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    routes.push(url.pathname + url.search);
    const reply = (value: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (options.delayMs) await sleep(options.delayMs);
    if (url.pathname === '/api/session') {
      const parent = url.searchParams.get('parentID');
      let rows = parent === 'null' ? sessions.filter((s) => !s.parentID)
        : sessions.filter((s) => s.parentID === parent);
      let seen = 0;
      if (parent && parent !== 'null') {
        seen = listCounts.get(parent) ?? 0;
        listCounts.set(parent, seen + 1);
      }
      if (options.childCounts && parent && parent !== 'null') {
        rows = rows.slice(0, options.childCounts[Math.min(seen, options.childCounts.length - 1)]);
      }
      if (options.newChildAfterFirstDiscover && parent === ROOT && seen > 0) {
        rows = sessions.filter((s) => s.parentID === ROOT);
      }
      if (options.reparentInListAfterFirst && parent && parent !== 'null' && seen > 0) {
        rows = rows.map((session) => {
          const replacement = options.reparentInListAfterFirst?.[session.id];
          return replacement ? { ...session, parentID: replacement } : session;
        });
      }
      return reply({ data: rows, cursor: { next: null, previous: null } });
    }
    const sessionMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
    if (sessionMatch) {
      const id = sessionMatch[1];
      const seenDetail = detailCounts.get(id) ?? 0;
      detailCounts.set(id, seenDetail + 1);
      const session = sessions.find((s) => s.id === id);
      if (!session) return reply({ error: 'not found' }, 404);
      const replacement = seenDetail > 0 ? options.reparentAfterFirst?.[id] : undefined;
      return reply(replacement ? { ...session, parentID: replacement } : session);
    }
    const messageMatch = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
    if (messageMatch) {
      const limit = Number(url.searchParams.get('limit') ?? 50);
      if (options.status413ForLimit && limit === options.status413ForLimit) return reply({ error: 'too large' }, 413);
      const ids = options.idsBySession?.[messageMatch[1]] ?? REAL_IDS;
      const cursor = url.searchParams.get('cursor');
      const start = cursor ? Number(cursor) : 0;
      const isTail = !cursor;
      if (isTail) orderPageCount += 1;
      const tailRead = isTail && orderPageCount > 1;
      if (tailRead && options.bumpOnTail) options.bumpOnTail(source);
      let data = ids.slice(start, start + limit).map((id, index) => ({
        id, type: options.userOnly ? 'user' : 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
        cost: 0.01,
        tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 30, write: 10 } },
        time: { created: 10_000 - (start + index) * 100, firstToken: 10_050 - (start + index) * 100, streamed: 10_200 - (start + index) * 100, completed: 10_300 - (start + index) * 100 }
      }));
      if (tailRead && options.unstableTail) {
        data = [{ ...data[0], id: 'msg_unstable_new', time: { created: 20_000, firstToken: 20_050, streamed: 20_200, completed: 20_300 } }, ...data];
      }
      let next = start + limit < ids.length ? String(start + limit) : null;
      if (options.duplicateOnce && duplicateCount === 0) { duplicateCount += 1; next = '0'; }
      if (next && options.bumpAfterFirstPage && !bumped) { bumped = true; options.bumpAfterFirstPage(source); }
      return reply({ data, cursor: { next, previous: null } });
    }
    return reply({ error: 'unlisted' }, 404);
  });
  return {
    server, base: '', dir, store, source, client, routes,
    backfill: new Backfill(client, store, source, () => {}),
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); }
  };
}

async function listen(s: Setup): Promise<string> {
  await new Promise<void>((resolve) => s.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(s.server.address() as { port: number }).port}`;
  // Replace the adapter with one bound to the ephemeral port.
  (s as any).client = new OpenCodeClient(base, 'token');
  (s as any).backfill = new Backfill(s.client, s.store, s.source, () => {});
  return base;
}

const closeAll: Array<() => void> = [];
afterEach(() => { for (const close of closeAll.splice(0)) close(); });

async function waitForJob(s: Setup, jobId: string, timeoutMs = 8000): Promise<any> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const job = s.store.getJob(jobId);
    if (job && ['completed', 'failed', 'paused'].includes(job.state)) {
      // Let the background runner finish its finally/save before the store is closed.
      await new Promise((resolve) => setTimeout(resolve, 200));
      return job;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return s.store.getJob(jobId);
}

describe('Stage 2 backfill integration', () => {
  it('walks a full tree with cursor.next&limit, reconciles the tail and reports coverage', async () => {
    const s = setup({ idsBySession: { [ROOT]: REAL_IDS.slice(0, 6), [CHILD_A]: REAL_IDS.slice(6, 8), [CHILD_B]: REAL_IDS.slice(0, 2) } });
    await listen(s);
    closeAll.push(() => { s.server.close(); s.close(); });
    s.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 2 });

    const { jobId } = s.backfill.start(CHILD_A, 'tree', 'full');
    const job = await waitForJob(s, jobId);
    expect(job.state).toBe('completed');

    const rootRoutes = s.routes.filter((r) => r.startsWith(`/api/session/${ROOT}/message`));
    expect(rootRoutes.some((r) => r.includes('order=desc') && r.includes('limit=2'))).toBe(true);
    const continuations = rootRoutes.filter((r) => r.includes('cursor='));
    expect(continuations.length).toBeGreaterThanOrEqual(2);
    expect(continuations.every((r) => !r.includes('order=') && r.includes('limit=2'))).toBe(true);
    const stored = s.store.allSteps(ROOT);
    expect(new Set(stored.map((step) => step.messageId)).size).toBe(stored.length);
    expect(stored[0].timing.created!).toBeGreaterThan(stored[stored.length - 1].timing.created!);

    const ctx: ApiContext = {
      store: s.store, source: s.source, live: { queueDepth: 0, lastEventAt: null, lastResyncAt: null } as any,
      backfill: s.backfill, localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
    };
    const response = handleApi('GET', `/v1/session/${CHILD_A}`, new URLSearchParams('scope=tree'), ctx);
    expect(response.ok).toBe(true);
    const summary = (response as any).data as SummaryDTO;
    expect(summary.scope).toBe('tree');
    expect(summary.scopeSessionIds).toHaveLength(3);
    expect(summary.indexedSteps).toBe(10);
    expect(summary.historyCoverage.discoveredSessions).toBe(3);
    expect(summary.historyCoverage.complete).toBe(true);
    expect(s.store.sessionSnapshot(ROOT)?.historyState).toBe('complete');
  }, 15000);

  it('marks a batch stale when the source generation changes mid-backfill', async () => {
    const s = setup({ bumpAfterFirstPage: (source) => source.bump() });
    await listen(s);
    closeAll.push(() => { s.server.close(); s.close(); });
    s.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 2 });
    const { jobId } = s.backfill.start(ROOT, 'own', 'full');
    const job = await waitForJob(s, jobId);
    expect(['failed', 'paused']).toContain(job.state);
    expect(job.errorClass === 'STALE_BATCH' || s.store.allSteps(ROOT).length === 0).toBe(true);
  }, 15000);

  it('reduces page size from 50 to 10 after an upstream 413 and still completes', async () => {
    const s = setup({ status413ForLimit: 50, idsBySession: { [ROOT]: REAL_IDS.slice(0, 4) } });
    await listen(s);
    closeAll.push(() => { s.server.close(); s.close(); });
    const { jobId } = s.backfill.start(ROOT, 'own', 'full');
    const job = await waitForJob(s, jobId);
    expect(job.state).toBe('completed');
    expect(s.routes.some((r) => r.includes('limit=50'))).toBe(true);
    expect(s.routes.some((r) => r.includes('limit=10'))).toBe(true);
    expect(s.store.allSteps(ROOT).length).toBe(4);
    expect(s.store.getChain(ROOT, 'messages:full')?.complete).toBe(1);
  }, 15000);

  it('coalesces repeated starts, then pauses and resumes for own and tree scopes', async () => {
    for (const scope of ['own', 'tree'] as const) {
      const s = setup({ delayMs: 120, idsBySession: { [ROOT]: REAL_IDS.slice(0, 4) } });
      await listen(s);
      closeAll.push(() => { s.server.close(); s.close(); });
      s.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 2 });
      const target = scope === 'tree' ? CHILD_A : ROOT;
      const first = s.backfill.start(target, scope, 'full');
      const second = s.backfill.start(target, scope, 'full');
      expect(second.jobId).toBe(first.jobId);
      expect(second.resumed).toBe(true);
      const cancelled = s.backfill.cancel(target, scope);
      expect(cancelled).toBe(true);
      expect(s.store.getJob(first.jobId)?.state).toBe('paused');
      await new Promise((resolve) => setTimeout(resolve, 300)); // let the cancelled runner release its slot
      const resumed = s.backfill.start(target, scope, 'full');
      expect(resumed.jobId).toBe(first.jobId);
      const job = await waitForJob(s, first.jobId, 12000);
      expect(job.state).toBe('completed');
    }
  }, 30000);

  it('discards a stale tail read and never marks history complete', async () => {
    const s = setup({ bumpOnTail: (source) => source.bump(), idsBySession: { [ROOT]: REAL_IDS.slice(0, 4) } });
    await listen(s);
    closeAll.push(() => { s.server.close(); s.close(); });
    s.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 2 });
    const { jobId } = s.backfill.start(ROOT, 'own', 'full');
    const job = await waitForJob(s, jobId);
    expect(job.state).toBe('failed');
    expect((job as any).error_class ?? job.errorClass).toBe('STALE_BATCH');
    expect(s.store.getChain(ROOT, 'messages:full')?.complete).not.toBe(1);
  }, 15000);

  it('keeps history partial when the final tail is unstable', async () => {
    const s = setup({ unstableTail: true, idsBySession: { [ROOT]: REAL_IDS.slice(0, 4) } });
    await listen(s);
    closeAll.push(() => { s.server.close(); s.close(); });
    s.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 2 });
    const { jobId } = s.backfill.start(ROOT, 'own', 'full');
    const job = await waitForJob(s, jobId);
    expect(job.state).toBe('paused');
    expect(s.store.getChain(ROOT, 'messages:full')?.complete).not.toBe(1);
    expect(s.store.sessionSnapshot(ROOT)?.historyState).toBe('partial');
  }, 15000);

  it('backfills and stays partial when a descendant set changes', async () => {
    const s = setup({ childCounts: [1, 2], idsBySession: { [CHILD_A]: REAL_IDS.slice(0, 2), [CHILD_B]: REAL_IDS.slice(2, 4) } });
    await listen(s);
    closeAll.push(() => { s.server.close(); s.close(); });
    s.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 2 });
    const { jobId } = s.backfill.start(ROOT, 'tree', 'full');
    const job = await waitForJob(s, jobId);
    expect(job.state).toBe('paused');
    expect(s.store.sessionSnapshot(CHILD_B)).not.toBeNull();
    // A changed descendant set pauses all members together and reopens their
    // full chains, so even a previously stable member is incomplete/partial.
    expect(s.store.getChain(CHILD_B, 'messages:full')?.complete).not.toBe(1);
    expect(s.store.sessionSnapshot(CHILD_B)?.historyState).toBe('partial');
  }, 15000);

  it('counts distinct message IDs across a duplicate page and across a restart', async () => {
    const s = setup({ duplicateOnce: true, delayMs: 150, idsBySession: { [ROOT]: REAL_IDS.slice(0, 3) } });
    await listen(s);
    closeAll.push(() => { s.server.close(); s.close(); });
    s.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 1 });
    const { jobId } = s.backfill.start(ROOT, 'own', 'full');
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(s.backfill.cancel(ROOT, 'own')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Restart with the same store/source: resumed chain must not double-count.
    const next = new Backfill(s.client, s.store, s.source, () => {});
    const resume = next.start(ROOT, 'own', 'full');
    expect(resume.resumed).toBe(true);
    await waitForJob(s, resume.jobId);
    expect(s.store.sessionSnapshot(ROOT)?.indexedCount).toBe(3);
    expect(new Set(s.store.allSteps(ROOT).map((x) => x.messageId)).size).toBe(3);
  }, 15000);

  it('fails a completed batch if the generation changes after the final yield', async () => {
    const s = setup({ idsBySession: { [ROOT]: REAL_IDS.slice(0, 2) } });
    await listen(s);
    closeAll.push(() => { s.server.close(); s.close(); });
    const current = () => (s.store.getChain(ROOT, 'messages:full')?.complete ? 2 : 1);
    const wrapped = {
      sourceId: s.source.sourceId,
      capture: current,
      isValid: (generation: number) => generation === current(),
      bump: () => {},
      changed: false,
      generationValue: 1
    } as any;
    const backfill = new Backfill(s.client, s.store, wrapped, () => {});
    const { jobId } = backfill.start(ROOT, 'own', 'full');
    const job = await waitForJob(s, jobId);
    expect(job.state).toBe('failed');
    expect((job as any).error_class).toBe('STALE_BATCH');
  }, 15000);

  it('pauses a tree when IDs are unchanged but a parent edge changes', async () => {
    const s = setup({
      reparentInListAfterFirst: { [CHILD_A]: CHILD_B },
      idsBySession: { [ROOT]: REAL_IDS.slice(0, 2), [CHILD_A]: REAL_IDS.slice(0, 2), [CHILD_B]: REAL_IDS.slice(2, 4) }
    });
    await listen(s);
    closeAll.push(() => { s.server.close(); s.close(); });
    s.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 2 });
    const { jobId } = s.backfill.start(ROOT, 'tree', 'full');
    const job = await waitForJob(s, jobId);
    expect(job.state).toBe('paused');
    expect(s.store.sessionSnapshot(CHILD_A)).not.toBeNull();
    expect(s.store.sessionSnapshot(CHILD_B)).not.toBeNull();
  }, 15000);

  it('updates session activity from a user-only page without indexing a step', async () => {
    const s = setup({ userOnly: true, idsBySession: { [ROOT]: REAL_IDS.slice(0, 2) } });
    await listen(s);
    closeAll.push(() => { s.server.close(); s.close(); });
    const { jobId } = s.backfill.start(ROOT, 'own', 'full');
    await waitForJob(s, jobId);
    const snapshot = s.store.sessionSnapshot(ROOT);
    expect(snapshot?.indexedCount).toBe(0);
    expect(snapshot?.activityAt).toBe(10_000); // real user message timestamp
    expect(s.store.allSteps(ROOT)).toHaveLength(0);
  }, 15000);

  it('tombstones a child discovered after its parent was deleted', async () => {
    const s = setup({ newChildAfterFirstDiscover: true, idsBySession: { [ROOT]: REAL_IDS.slice(0, 2), [CHILD_A]: REAL_IDS.slice(0, 2) } });
    await listen(s);
    closeAll.push(() => { s.server.close(); s.close(); });
    s.store.tombstoneTree(s.source.sourceId, ROOT, 1, () => 1);
    const { jobId } = s.backfill.start(ROOT, 'tree', 'full');
    await waitForJob(s, jobId);
    expect(s.store.sessionSnapshot(CHILD_A)?.deleted).toBe(1);
  }, 15000);
});

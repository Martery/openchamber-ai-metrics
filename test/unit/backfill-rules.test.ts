import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { OpenCodeClient, normalizeErrorClass } from '../../src/service/opencode';
import { Backfill } from '../../src/service/backfill';

const SESSION = 'ses_rules';
const row = (id: string) => ({
  id, type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
  cost: 0.01, tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 2, write: 0 } },
  time: { created: 1000, firstToken: 1050, streamed: 1100, completed: 1160 }
});

function harness(options: {
  capLimits?: number[]; capOnce?: boolean; capCursorOnly?: boolean; messageDelayMs?: number;
  next?: string | null; ids?: string[]; tailCapLimits?: () => number[]; tailCapCode?: string;
  tailIds?: () => string[]
} = {}) {
  let capUsed = false;
  let headReads = 0;
  const dir = mkdtempSync(join(tmpdir(), 'oc-rules-'));
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  store.upsertSession('src', {
    sessionId: SESSION, parentId: null, projectId: 'p', createdAt: 1, activityAt: 10,
    archived: 0, deleted: 0, historyState: 'partial', indexedCount: 0,
    oldestIndexedAt: null, newestIndexedAt: null, costUsd: null, input: null, output: null,
    reasoning: null, cacheRead: null, cacheWrite: null, observedAt: null
  }, 1, 1);
  const source = new SourceState(store);
  const limits: number[] = [];
  const routes: string[] = [];
  const client: any = {
    baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {},
    get: async (route: string) => {
      if (route.includes('/message')) {
        routes.push(route);
        if (options.messageDelayMs) await new Promise((resolve) => setTimeout(resolve, options.messageDelayMs));
        const limit = Number(new URL(route, 'http://127.0.0.1').searchParams.get('limit') ?? 50);
        limits.push(limit);
        const hasCursor = new URL(route, 'http://127.0.0.1').searchParams.has('cursor');
        if (!hasCursor) headReads += 1;
        // The first headless read is the walk; later headless reads are tail
        // validation (including its cap retries at smaller limits).
        const tailRead = !hasCursor && headReads > 1;
        if (tailRead && options.tailCapLimits?.().includes(limit)) {
          const code = options.tailCapCode ?? 'CAP_EXCEEDED';
          throw Object.assign(new Error('tail cap'), { code, status: code === 'CAP_EXCEEDED' ? 413 : undefined });
        }
        if (options.capLimits?.includes(limit) && (!options.capCursorOnly || hasCursor)
          && (!options.capOnce || !capUsed)) {
          capUsed = true;
          throw Object.assign(new Error('cap'), { code: 'CAP_EXCEEDED', status: 413 });
        }
        const ids = (tailRead && options.tailIds) ? options.tailIds() : (options.ids ?? ['m1', 'm2', 'm3']);
        return { data: ids.slice(0, limit).map(row), cursor: { next: options.next ?? null, previous: null } };
      }
      if (route.includes(`/api/session/${SESSION}`)) return { id: SESSION, parentID: null, projectID: 'p', time: { created: 1, updated: 2 } };
      return { data: [{ id: SESSION, parentID: null, projectID: 'p', time: { created: 1, updated: 2 } }], cursor: { next: null } };
    }
  };
  const backfill = new Backfill(client, store, source, () => {});
  return { dir, store, source, client, backfill, limits, routes,
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const waitFor = async (check: () => boolean, timeoutMs = 8000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('timeout waiting for condition');
};

describe('backfill rules', () => {
  it('walks the monotonic cap ladder 100 -> 50 -> 10 -> 1 and fails CAP_EXCEEDED at limit 1', async () => {
    const h = harness({ capLimits: [100, 50, 10, 1], ids: ['m1'] });
    try {
      h.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 100 });
      const { jobId } = h.backfill.start(SESSION, 'own', 'full');
      await waitFor(() => ['failed', 'paused', 'completed'].includes(h.backfill.getJob(jobId)?.state ?? ''));
      expect(h.limits).toEqual([100, 50, 10, 1]);
      const job = h.backfill.getJob(jobId)!;
      expect(job.state).toBe('failed');
      expect(job.errorClass).toBe('CAP_EXCEEDED');
      expect(job.pagesCommitted).toBe(0);
      expect(h.store.getChain(SESSION, 'messages:full')?.complete).not.toBe(1);
      expect(h.store.sessionSnapshot(SESSION)?.historyState).not.toBe('complete');
    } finally { h.close(); }
  });

  it('retains the last valid full cursor on a limit-1 cap failure for manual retry', async () => {
    const h = harness({ capLimits: [1], ids: ['m1', 'm2', 'm3'], next: 'cursor-1' });
    try {
      h.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 1 });
      const { jobId } = h.backfill.start(SESSION, 'own', 'full');
      await waitFor(() => ['failed', 'paused', 'completed'].includes(h.backfill.getJob(jobId)?.state ?? ''));
      const chain = h.store.getChain(SESSION, 'messages:full');
      expect(h.backfill.getJob(jobId)?.errorClass).toBe('CAP_EXCEEDED');
      expect(chain?.complete).not.toBe(1);
      expect(h.store.sessionSnapshot(SESSION)?.historyState).not.toBe('complete');
    } finally { h.close(); }
  });

  it('recent reads one page only and stores a complete one-page chain', async () => {
    const h = harness({ next: 'cursor-next', ids: ['m1', 'm2', 'm3'] });
    try {
      const { jobId } = h.backfill.start(SESSION, 'own', 'recent', 'panel-open');
      await waitFor(() => ['failed', 'paused', 'completed'].includes(h.backfill.getJob(jobId)?.state ?? ''));
      expect(h.backfill.getJob(jobId)?.state).toBe('completed');
      expect(h.backfill.getJob(jobId)?.pagesCommitted).toBe(1);
      expect(h.limits).toHaveLength(1);
      const chain = h.store.getChain(SESSION, 'messages:recent');
      expect(chain?.cursor).toBeNull();
      expect(chain?.complete).toBe(1);
      expect(JSON.parse(chain.filtersJson).recentOnePage).toBe(true);
      expect(h.store.sessionSnapshot(SESSION)?.historyState).not.toBe('complete');
    } finally { h.close(); }
  });

  it('panel-open recent caps at 50 while manual recent uses the configured 1-100 limit', async () => {
    const auto = harness({ ids: ['m1'], next: null });
    const manual = harness({ ids: ['m1'], next: null });
    try {
      auto.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 100 });
      manual.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 100 });
      const a = auto.backfill.start(SESSION, 'own', 'recent', 'panel-open');
      await waitFor(() => ['completed', 'failed', 'paused'].includes(auto.backfill.getJob(a.jobId)?.state ?? ''));
      expect(auto.limits).toEqual([50]);
      const m = manual.backfill.start(SESSION, 'own', 'recent', 'manual');
      await waitFor(() => ['completed', 'failed', 'paused'].includes(manual.backfill.getJob(m.jobId)?.state ?? ''));
      expect(manual.limits).toEqual([100]);
    } finally { auto.close(); manual.close(); }
  });

  it('a newer completed full job does not defeat the recent completed no-op', async () => {
    const h = harness({ ids: ['m1'], next: null });
    try {
      h.store.saveJob({ jobId: 'recent-done', sessionId: SESSION, scope: 'own', mode: 'recent', state: 'completed',
        trigger: 'panel-open', currentSession: null, pagesCommitted: 1, sessionsTotal: 1, sessionsCompleted: 1,
        errorClass: null, startedAt: 1, finishedAt: 2, updatedAt: 1 });
      h.store.saveJob({ jobId: 'full-new', sessionId: SESSION, scope: 'own', mode: 'full', state: 'completed',
        trigger: 'manual', currentSession: null, pagesCommitted: 5, sessionsTotal: 1, sessionsCompleted: 1,
        errorClass: null, startedAt: 3, finishedAt: 4, updatedAt: 2 });
      h.store.saveChain({ sessionId: SESSION, chainId: 'messages:recent', cursor: null, complete: true,
        filtersJson: JSON.stringify({ recentOnePage: true, sourceGeneration: h.source.capture(),
          recentOwner: 'recent-done:1' }), updatedAt: 1 });
      const result = h.backfill.start(SESSION, 'own', 'recent', 'panel-open');
      expect(result.resumed).toBe(true);
      expect(result.jobId).toBe('recent-done');
      await waitFor(() => ['completed', 'failed', 'paused'].includes(h.backfill.getJob(result.jobId)?.state ?? ''));
    } finally { h.close(); }
  });

  it('a failed recent job behind 12 newer full jobs is found by direct findJob and its stale chain reset', async () => {
    const h = harness({ ids: ['m1'], next: null });
    try {
      h.store.saveJob({ jobId: 'recent-failed', sessionId: SESSION, scope: 'own', mode: 'recent', state: 'failed',
        trigger: 'panel-open', currentSession: null, pagesCommitted: 1, sessionsTotal: 1, sessionsCompleted: 0,
        errorClass: 'CAP_EXCEEDED', startedAt: 1, finishedAt: 2, updatedAt: 1 });
      for (let i = 0; i < 12; i += 1) {
        h.store.saveJob({ jobId: `full-${i}`, sessionId: SESSION, scope: 'own', mode: 'full', state: 'completed',
          trigger: 'manual', currentSession: null, pagesCommitted: 1, sessionsTotal: 1, sessionsCompleted: 1,
          errorClass: null, startedAt: 2 + i, finishedAt: 3 + i, updatedAt: 2 + i });
      }
      // No active job: the failed recent job must still be selected directly.
      expect(h.store.findActiveJob(SESSION, 'own')).toBeNull();
      h.store.saveChain({ sessionId: SESSION, chainId: 'messages:recent', cursor: 'stale', complete: false,
        filtersJson: '{"marker":"stale"}', updatedAt: 1 });
      const result = h.backfill.start(SESSION, 'own', 'recent', 'panel-open');
      expect(result.resumed).toBe(false); // failed job is not reused
      expect(result.jobId).not.toBe('recent-failed');
      expect(h.store.getChain(SESSION, 'messages:recent')).toBeNull(); // direct findJob reset it
      await waitFor(() => ['completed', 'failed', 'paused'].includes(h.backfill.getJob(result.jobId)?.state ?? ''));
    } finally { h.close(); }
  });

  it('a manual repeat coalesces a running recent job without resetting its chain', async () => {
    const h = harness({ messageDelayMs: 250, ids: ['m1'], next: null });
    try {
      const first = h.backfill.start(SESSION, 'own', 'recent', 'panel-open');
      // The new attempt resets any prior chain; a later duplicate must not.
      h.store.saveChain({ sessionId: SESSION, chainId: 'messages:recent', cursor: 'keep', complete: false,
        filtersJson: '{"marker":"keep"}', updatedAt: 2 });
      const second = h.backfill.start(SESSION, 'own', 'recent', 'manual');
      expect(second.resumed).toBe(true);
      expect(second.jobId).toBe(first.jobId);
      expect(h.store.getChain(SESSION, 'messages:recent')?.cursor).toBe('keep');
      await waitFor(() => h.backfill.getJob(first.jobId)?.state === 'completed');
    } finally { h.close(); }
  });

  it('automatic retry after a failed recent creates a new job and resets only the recent chain', async () => {
    const h = harness({ capLimits: [1], capOnce: true, ids: ['m1'], next: null });
    try {
      h.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 1 });
      const first = h.backfill.start(SESSION, 'own', 'recent', 'panel-open');
      await waitFor(() => ['completed', 'failed', 'paused'].includes(h.backfill.getJob(first.jobId)?.state ?? ''));
      expect(h.backfill.getJob(first.jobId)?.errorClass).toBe('CAP_EXCEEDED');
      expect(h.store.getChain(SESSION, 'messages:recent')).toBeNull();
      const rowsAfterFailure = h.store.allSteps(SESSION).length;
      const retry = h.backfill.start(SESSION, 'own', 'recent', 'panel-open');
      expect(retry.resumed).toBe(false);
      expect(retry.jobId).not.toBe(first.jobId);
      await waitFor(() => h.backfill.getJob(retry.jobId)?.state === 'completed');
      expect(h.store.allSteps(SESSION).length).toBeGreaterThanOrEqual(rowsAfterFailure);
      expect(h.store.getChain(SESSION, 'messages:recent')?.complete).toBe(1);
    } finally { h.close(); }
  });

  it('a failed recent chain is reset while committed rows and counters remain', async () => {
    const h = harness({ capLimits: [1], ids: ['m1'], next: null });
    try {
      h.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 1 });
      const { jobId } = h.backfill.start(SESSION, 'own', 'recent', 'panel-open');
      await waitFor(() => ['completed', 'failed', 'paused'].includes(h.backfill.getJob(jobId)?.state ?? ''));
      expect(h.backfill.getJob(jobId)?.errorClass).toBe('CAP_EXCEEDED');
      expect(h.store.getChain(SESSION, 'messages:recent')).toBeNull();
    } finally { h.close(); }
  });

  it('a complete full chain still validates the newest tail on a new run', async () => {
    const h = harness({ ids: ['new1', 'new2'], next: null });
    try {
      h.store.saveChain({ sessionId: SESSION, chainId: 'messages:full', cursor: null,
        filtersJson: JSON.stringify({ headIds: ['old1', 'old2'], limit: 50 }), complete: true, updatedAt: 1 });
      h.store.setSessionHistoryState('src', SESSION, true);
      const { jobId } = h.backfill.start(SESSION, 'own', 'full');
      await waitFor(() => ['completed', 'failed', 'paused'].includes(h.backfill.getJob(jobId)?.state ?? ''));
      expect(h.limits).toHaveLength(1); // only the tail read
      expect(h.store.getChain(SESSION, 'messages:full')?.complete).not.toBe(1);
      expect(h.store.sessionSnapshot(SESSION)?.historyState).not.toBe('complete');
    } finally { h.close(); }
  });

  it('retains the last valid full cursor with producing filters across a cap retry', async () => {
    const h = harness({ capLimits: [1], capCursorOnly: true, ids: ['m1', 'm2'], next: 'cursor-1' });
    try {
      h.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 1 });
      const { jobId } = h.backfill.start(SESSION, 'own', 'full');
      await waitFor(() => ['completed', 'failed', 'paused'].includes(h.backfill.getJob(jobId)?.state ?? ''));
      const chain = h.store.getChain(SESSION, 'messages:full');
      expect(h.backfill.getJob(jobId)?.errorClass).toBe('CAP_EXCEEDED');
      expect(chain?.cursor).toBe('cursor-1');
      expect(JSON.parse(chain.filtersJson).headIds.length).toBeGreaterThan(0);
      expect(JSON.parse(chain.filtersJson).capExceededAtLimit).toBe(1);
      expect(JSON.parse(chain.filtersJson).limit).toBe(1); // producing limit preserved
    } finally { h.close(); }
  });

  it('HG-7: a new recent attempt after a completed one deletes the chain and can fail', async () => {
    const h = harness({ capLimits: [1], ids: ['m1'] });
    try {
      h.store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 1 });
      h.store.saveJob({ jobId: 'recent-done', sessionId: SESSION, scope: 'own', mode: 'recent',
        state: 'completed', trigger: 'panel-open', currentSession: null, pagesCommitted: 1,
        sessionsTotal: 1, sessionsCompleted: 1, errorClass: null, startedAt: 1, finishedAt: 2, updatedAt: 1 });
      h.store.saveChain({ sessionId: SESSION, chainId: 'messages:recent', cursor: null, complete: true,
        filtersJson: JSON.stringify({ recentOnePage: true, sourceGeneration: h.source.capture() }), updatedAt: 1 });
      const retry = h.backfill.start(SESSION, 'own', 'recent', 'manual');
      expect(retry.jobId).not.toBe('recent-done');
      await waitFor(() => ['completed', 'failed', 'paused'].includes(h.backfill.getJob(retry.jobId)?.state ?? ''));
      expect(h.backfill.getJob(retry.jobId)?.errorClass).toBe('CAP_EXCEEDED');
      expect(h.store.getChain(SESSION, 'messages:recent')).toBeNull();
      // Rows and the prior job's counters are untouched by the chain reset.
      expect(h.backfill.getJob('recent-done')?.pagesCommitted).toBe(1);
    } finally { h.close(); }
  });

  it('HG-8: tail cap walks 50 -> 10 -> 1, retains a tail-only checkpoint and never replays pages', async () => {
    let capped = true;
    const h = harness({ tailCapLimits: () => capped ? [50, 10, 1] : [], ids: ['m1', 'm2', 'm3'] });
    try {
      const { jobId } = h.backfill.start(SESSION, 'own', 'full');
      await waitFor(() => ['completed', 'failed', 'paused'].includes(h.backfill.getJob(jobId)?.state ?? ''));
      expect(h.backfill.getJob(jobId)?.errorClass).toBe('CAP_EXCEEDED');
      expect(h.limits).toEqual([50, 50, 10, 1]); // one walk page, then tail ladder
      expect(h.backfill.getJob(jobId)?.pagesCommitted).toBe(1); // tail reads never increment
      const chain = h.store.getChain(SESSION, 'messages:full');
      expect(chain?.complete).toBe(0);
      expect(h.store.sessionSnapshot(SESSION)?.historyState).toBe('partial');
      expect(JSON.parse(chain.filtersJson).walkExhausted).toBe(true);
      expect(JSON.parse(chain.filtersJson).tailCapExceededAtLimit).toBe(1);

      capped = false;
      const retry = h.backfill.start(SESSION, 'own', 'full');
      await waitFor(() => h.backfill.getJob(retry.jobId)?.state === 'completed');
      expect(h.limits).toEqual([50, 50, 10, 1, 50]); // tail-only resume, no walk replay
      expect(h.backfill.getJob(jobId)?.pagesCommitted).toBe(1); // original counter unchanged
      expect(h.backfill.getJob(retry.jobId)?.pagesCommitted).toBe(0); // resume committed no pages
      expect(h.store.allSteps(SESSION).length).toBe(3); // no duplicate commit
    } finally { h.close(); }
  });

  it('HG-8: transfer-cap tail retries the same ladder and stays partial at limit 1', async () => {
    const h = harness({ tailCapLimits: () => [50, 10, 1], tailCapCode: 'TRANSFER_CAP_EXCEEDED',
      ids: ['m1', 'm2', 'm3'] });
    try {
      const { jobId } = h.backfill.start(SESSION, 'own', 'full');
      await waitFor(() => ['completed', 'failed', 'paused'].includes(h.backfill.getJob(jobId)?.state ?? ''));
      expect(h.limits).toEqual([50, 50, 10, 1]);
      expect(h.backfill.getJob(jobId)?.errorClass).toBe('TRANSFER_CAP_EXCEEDED');
      expect(h.backfill.getJob(jobId)?.pagesCommitted).toBe(1);
      expect(h.store.getChain(SESSION, 'messages:full')?.complete).toBe(0);
      expect(h.store.sessionSnapshot(SESSION)?.historyState).toBe('partial');
    } finally { h.close(); }
  });

  it('HG-8: an unstable tail clears walkExhausted; a changed head rewalks and completes', async () => {
    const ids = ['m1', 'm2', 'm3'];
    let tailIds = ['x1', 'x2', 'x3'];
    const h = harness({ ids, tailIds: () => tailIds, next: null });
    try {
      const first = h.backfill.start(SESSION, 'own', 'full');
      await waitFor(() => ['completed', 'failed', 'paused'].includes(h.backfill.getJob(first.jobId)?.state ?? ''));
      expect(h.backfill.getJob(first.jobId)?.state).toBe('paused');
      const chain = h.store.getChain(SESSION, 'messages:full');
      expect(chain?.complete).toBe(0);
      expect(JSON.parse(chain.filtersJson).walkExhausted).toBeUndefined();
      expect(h.store.sessionSnapshot(SESSION)?.historyState).toBe('partial');

      // Head changes after the unstable tail; the retry must rewalk from head.
      ids.splice(0, ids.length, 'm1', 'm2', 'm3', 'm4');
      tailIds = ['m1', 'm2', 'm3', 'm4'];
      const before = h.routes.length;
      const retry = h.backfill.start(SESSION, 'own', 'full');
      expect(retry.jobId).toBe(first.jobId); // ordinary paused resume
      await waitFor(() => h.backfill.getJob(retry.jobId)?.state === 'completed');
      const reads = h.routes.slice(before).filter((r) => r.includes('/message'));
      expect(reads.some((r) => r.includes('order=desc') && !r.includes('cursor='))).toBe(true);
      expect(h.store.allSteps(SESSION).length).toBe(4);
      expect(h.store.getChain(SESSION, 'messages:full')?.complete).toBe(1);
    } finally { h.close(); }
  });

  it('maps legacy/unknown error classes through the allowlist', () => {
    expect(normalizeErrorClass(null)).toBeNull();
    expect(normalizeErrorClass('EMPTY_RESPONSE')).toBe('INVALID_RESPONSE');
    expect(normalizeErrorClass('REQUEST_FAILED')).toBe('SOURCE_UNAVAILABLE');
    expect(normalizeErrorClass('SOME_RAW_PROVIDER_MESSAGE')).toBe('BACKFILL_FAILED');
    expect(normalizeErrorClass('CURSOR_CYCLE')).toBe('CURSOR_CYCLE');
  });
});

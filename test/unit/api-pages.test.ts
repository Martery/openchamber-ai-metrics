import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store, type SessionSnapshot } from '../../src/service/store';
import { handleApi, type ApiContext } from '../../src/service/api';
import { decodeCursor } from '../../src/shared/cursors';
import type { Page, SessionListItem, StepMetrics, SummaryDTO, TreeRowDTO } from '../../src/shared/contracts';

function snap(id: string, parentId: string | null, indexed: number): SessionSnapshot {
  return {
    sessionId: id, parentId, projectId: 'p', createdAt: 1, activityAt: 1000 - indexed,
    archived: 0, deleted: 0, historyState: 'partial', indexedCount: indexed,
    oldestIndexedAt: 1, newestIndexedAt: 1000, costUsd: null, input: null, output: null,
    reasoning: null, cacheRead: null, cacheWrite: null, observedAt: null
  };
}

describe('Stage 2 API pagination', () => {
  it('pages the recent-session picker with bound opaque cursors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-pages-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      for (const [id, parent] of [['ses_a', null], ['ses_b', null], ['ses_c', null]] as const) {
        store.upsertSession('src', snap(id, parent, 1), 1, 1);
      }
      const ctx: ApiContext = {
        store, source: { sourceId: 'src', generationValue: 1, changed: false } as any,
        live: {} as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const first = handleApi('GET', '/v1/sessions', new URLSearchParams('limit=1'), ctx) as any;
      expect(first.ok).toBe(true);
      const page1 = first.data as Page<SessionListItem>;
      expect(page1.items).toHaveLength(1);
      expect(page1.nextCursor).not.toBeNull();
      expect(page1.overflowCount).toBe(2);
      const decoded = decodeCursor(page1.nextCursor, {
        sourceId: 'src', kind: 'sessions', scope: 'own', revision: '0', sourceGeneration: '1', settings: JSON.stringify(ctx.backfill.settings)
      });
      expect(decoded).toBe(page1.items[0].sessionId);
      const second = handleApi('GET', '/v1/sessions', new URLSearchParams(`limit=1&cursor=${encodeURIComponent(page1.nextCursor!)}`), ctx) as any;
      expect(second.ok).toBe(true);
      expect((second.data as Page<SessionListItem>).items[0].sessionId).not.toBe(page1.items[0].sessionId);
      // A revision bump invalidates the opaque cursor; the next request restarts.
      store.bumpAggregate('global');
      const invalidated = handleApi('GET', '/v1/sessions', new URLSearchParams(`limit=1&cursor=${encodeURIComponent(page1.nextCursor!)}`), ctx) as any;
      expect((invalidated.data as Page<SessionListItem>).items[0].sessionId).toBe(page1.items[0].sessionId);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('bounds the tree route with overflowCount and a next cursor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-treepage-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap('ses_root', null, 1), 1, 1);
      store.upsertSession('src', snap('ses_child', 'ses_root', 2), 1, 1);
      const ctx: ApiContext = {
        store, source: { sourceId: 'src', generationValue: 1, changed: false } as any,
        live: {} as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const response = handleApi('GET', '/v1/session/ses_root/tree', new URLSearchParams('scope=tree&limit=1'), ctx) as any;
      expect(response.ok).toBe(true);
      const page = response.data as Page<TreeRowDTO>;
      expect(page.items).toHaveLength(1);
      expect(page.overflowCount).toBe(1);
      expect(page.nextCursor).not.toBeNull();
      expect(page.items[0].treeIndexedSteps).toBe(3);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

function stepOf(id: string, sessionId: string, created: number): StepMetrics {
  return {
    messageId: id, sessionId, turnId: null, agent: 'build', providerId: 'opencode', modelId: 'm', modelVariant: null,
    timing: { created, firstToken: created + 50, streamed: created + 200, completed: created + 300 },
    tokens: { input: 100, output: 40, reasoning: 10, cacheRead: 30, cacheWrite: 10 },
    costUsd: 0.01, costSource: 'assistant_message', costKind: 'reported_or_estimated',
    finish: 'stop', errorType: null, errorStatus: null, fieldHash: id
  };
}

describe('Stage 2 DTO and ordering contract', () => {
  it('reports real ancestry depth, global step order, and partial snapshot coverage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-dto-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      const root = snap('ses_root', null, 1);
      const child = snap('ses_child', 'ses_root', 1);
      const grand = snap('ses_grand', 'ses_child', 1);
      store.upsertSession('src', { ...root, costUsd: 0.03, input: 100, output: 40, reasoning: 10, cacheRead: 30, cacheWrite: 10, historyState: 'complete' }, 1, 1);
      store.upsertSession('src', child, 1, 1);
      store.upsertSession('src', grand, 1, 1);
      store.upsertStep('src', stepOf('msg_old', 'ses_child', 1000), [], 1);
      store.upsertStep('src', stepOf('msg_new', 'ses_grand', 3000), [], 1);
      store.upsertStep('src', stepOf('msg_mid', 'ses_root', 2000), [], 1);

      const ctx: ApiContext = {
        store, source: { sourceId: 'src', generationValue: 1, changed: false } as any,
        live: {} as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const summaryResponse = handleApi('GET', '/v1/session/ses_root', new URLSearchParams('scope=tree'), ctx) as any;
      expect(summaryResponse.ok).toBe(true);
      const summary = summaryResponse.data as SummaryDTO;
      expect(summary.latestSteps.map((s) => s.messageId)).toEqual(['msg_new', 'msg_mid', 'msg_old']);
      expect(summary.costLabel).toBe('Sum of session recorded totals');
      expect(summary.sessionRecordedCost.value).toBe(0.03);
      expect(summary.sessionRecordedCost.coverage).toMatchObject({ known: 1, total: 3, complete: false });

      const treeResponse = handleApi('GET', '/v1/session/ses_root/tree', new URLSearchParams('scope=tree&limit=10'), ctx) as any;
      const tree = (treeResponse.data as Page<TreeRowDTO>).items;
      expect(tree.find((row) => row.sessionId === 'ses_root')?.depth).toBe(0);
      expect(tree.find((row) => row.sessionId === 'ses_child')?.depth).toBe(1);
      expect(tree.find((row) => row.sessionId === 'ses_grand')?.depth).toBe(2);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('breakdown cursors and generated tokens', () => {
  it('binds breakdown cursors to the requested kind and reports generated-token cohorts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-breakdown-cursor-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      const a = stepOf('msg_a', 'ses_root', 2000);
      const b = stepOf('msg_b', 'ses_root', 1000);
      store.upsertSession('src', snap('ses_root', null, 0), 1, 1);
      store.upsertStep('src', { ...a, agent: 'alpha', modelId: 'm1', costUsd: 0.01 }, [], 1);
      store.upsertStep('src', { ...b, agent: 'beta', modelId: 'm2', costUsd: null }, [], 1);
      const ctx: ApiContext = {
        store, source: { sourceId: 'src', generationValue: 1, changed: false } as any, live: {} as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const agents = handleApi('GET', '/v1/session/ses_root/breakdowns', new URLSearchParams('kind=agents&limit=1'), ctx) as any;
      const cursor = (agents.data as Page<unknown>).nextCursor!;
      expect(cursor).not.toBeNull();
      const crossTab = handleApi('GET', '/v1/session/ses_root/breakdowns', new URLSearchParams(`kind=models&limit=1&cursor=${encodeURIComponent(cursor)}`), ctx) as any;
      const fresh = handleApi('GET', '/v1/session/ses_root/breakdowns', new URLSearchParams('kind=models&limit=1'), ctx) as any;
      expect((crossTab.data as Page<any>).items[0].label).toBe((fresh.data as Page<any>).items[0].label);
      const group = (fresh.data as Page<any>).items[0];
      expect(group.coverage.cost).toMatchObject({ known: 1, total: 1 });
      expect(group.generatedTokens).toBeLessThan(group.totalTokens); // output+reasoning, not total tokens
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('Stage 3 API completeness', () => {
  it('preserves null token measures when all token fields are missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-null-tokens-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap('ses_root', null, 0), 1, 1);
      store.upsertStep('src', {
        ...stepOf('msg_null', 'ses_root', 1000),
        tokens: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null },
        costUsd: null
      }, [], 1);
      const ctx: ApiContext = {
        store, source: { sourceId: 'src', generationValue: 1, changed: false } as any, live: {} as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const response = handleApi('GET', '/v1/session/ses_root/breakdowns', new URLSearchParams('kind=agents'), ctx) as any;
      const group = (response.data as Page<any>).items[0];
      expect(group.generatedTokens).toBeNull();
      expect(group.totalTokens).toBeNull();
      expect(group.partial).toBe(true);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('requires every step totalAvailable for occupied-time completeness', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-tool-completeness-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap('ses_root', null, 0), 1, 1);
      store.upsertStep('src', stepOf('msg_a', 'ses_root', 1000), [], 1);
      store.upsertStep('src', stepOf('msg_b', 'ses_root', 2000), [], 1);
      (store as any).allTools = () => [
        { messageId: 'msg_a', toolId: 't1', name: 'Bash', createdAt: 1050, ranAt: 1100, completedAt: 1200, status: 'completed', executed: 1, errorType: null, errorStatus: null },
        { messageId: 'msg_b', toolId: 't2', name: 'Bash', createdAt: 2050, ranAt: null, completedAt: null, status: 'running', executed: 1, errorType: null, errorStatus: null }
      ];
      const ctx: ApiContext = {
        store, source: { sourceId: 'src', generationValue: 1, changed: false } as any, live: {} as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const response = handleApi('GET', '/v1/session/ses_root', new URLSearchParams('scope=own'), ctx) as any;
      const summary = response.data as SummaryDTO;
      expect(summary.toolOccupiedMs.value).toBe(100);
      expect(summary.toolOccupiedMs.coverage).toMatchObject({ known: 1, total: 2, complete: false });
      expect(summary.otherAfterStreamMs.coverage.complete).toBe(false);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('sums valid tool unions with partial coverage and leaves only residual invalid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-partial-tools-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap('ses_root', null, 0), 1, 1);
      store.upsertStep('src', stepOf('msg_tool', 'ses_root', 1000), [], 1);
      (store as any).allTools = () => [{
        messageId: 'msg_tool', toolId: 't1', name: 'Bash', createdAt: 1100, ranAt: null,
        completedAt: null, status: 'running', executed: 1, errorType: null, errorStatus: null
      }];
      const ctx: ApiContext = {
        store, source: { sourceId: 'src', generationValue: 1, changed: false } as any, live: {} as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const response = handleApi('GET', '/v1/session/ses_root', new URLSearchParams('scope=own'), ctx) as any;
      const summary = response.data as SummaryDTO;
      expect(summary.toolOccupiedMs.coverage.complete).toBe(false);
      expect(summary.otherAfterStreamMs.value).toBeNull();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('watch leases', () => {
  it('renews leases for the selected session and all tree members', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-tree-lease-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap('ses_root', null, 0), 1, 1);
      store.upsertSession('src', snap('ses_child', 'ses_root', 0), 1, 1);
      store.upsertSession('src', snap('ses_grand', 'ses_child', 0), 1, 1);
      const watched: string[] = [];
      const ctx: ApiContext = {
        store, source: { sourceId: 'src', generationValue: 1, changed: false } as any,
        live: { watch: (id: string) => watched.push(id), queueDepth: 0, lastEventAt: null, lastResyncAt: null } as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      handleApi('GET', '/v1/session/ses_grand', new URLSearchParams('scope=tree'), ctx);
      expect(watched).toContain('ses_grand');
      expect(watched).toContain('ses_root');
      expect(watched).toContain('ses_child');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('cursor invalidation and cost completeness', () => {
  it('invalidates list cursors when a descendant backfill bumps the global revision', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cursor-inv-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap('ses_root', null, 0), 1, 1);
      store.upsertSession('src', snap('ses_child', 'ses_root', 0), 1, 1);
      store.upsertSession('src', snap('ses_root2', null, 0), 1, 1); // picker needs two roots to paginate
      const ctx: ApiContext = {
        store, source: { sourceId: 'src', generationValue: 1, changed: false } as any, live: {} as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const revisionBefore = store.aggregateVersion('global');
      const first = handleApi('GET', '/v1/sessions', new URLSearchParams('limit=1'), ctx) as any;
      const cursor = (first.data as Page<SessionListItem>).nextCursor!;
      expect(revisionBefore).toBe(0);
      expect(cursor).not.toBeNull();
      expect(store.commitBackfillPage('src', [{ step: stepOf('msg_child', 'ses_child', 5000), tools: [] }], 'ses_child', 1, () => 1)).toBe(true);
      expect(store.aggregateVersion('global')).toBe(1);
      const after = handleApi('GET', '/v1/sessions', new URLSearchParams(`limit=1&cursor=${encodeURIComponent(cursor)}`), ctx) as any;
      const fresh = handleApi('GET', '/v1/sessions', new URLSearchParams('limit=1'), ctx) as any;
      expect((after.data as Page<SessionListItem>).items[0].sessionId)
        .toBe((fresh.data as Page<SessionListItem>).items[0].sessionId);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('marks cost complete from cost/history coverage even when token components are unknown', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cost-complete-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', { ...snap('ses_root', null, 0), costUsd: 0.03, historyState: 'complete' }, 1, 1);
      const ctx: ApiContext = {
        store, source: { sourceId: 'src', generationValue: 1, changed: false } as any, live: {} as any,
        backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const response = handleApi('GET', '/v1/session/ses_root', new URLSearchParams('scope=own'), ctx) as any;
      const summary = response.data as SummaryDTO;
      expect(summary.totalTokens.value).toBeNull();
      expect(summary.sessionRecordedCost.value).toBe(0.03);
      expect(summary.sessionRecordedCost.coverage).toEqual({ known: 1, total: 1, complete: true });
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

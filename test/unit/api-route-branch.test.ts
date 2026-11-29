import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleApi, type ApiContext } from '../../src/service/api';
import { Store, type SessionSnapshot } from '../../src/service/store';

const snap = (id: string, parentId: string | null, indexed: number): SessionSnapshot => ({
  sessionId: id, parentId, projectId: 'p', createdAt: 1, activityAt: 1000 - indexed,
  archived: 0, deleted: 0, historyState: 'complete', indexedCount: indexed,
  oldestIndexedAt: 1, newestIndexedAt: 1000, costUsd: 0.01, input: 10, output: 5,
  reasoning: 1, cacheRead: 2, cacheWrite: 0, observedAt: 1000
});
const step = (id: string, sessionId = 'ses_root') => ({
  messageId: id, sessionId, turnId: null, agent: 'build', providerId: 'opencode',
  modelId: 'm', modelVariant: null,
  timing: { created: 100, firstToken: 150, streamed: 200, completed: 260 },
  tokens: { input: 10, output: 5, reasoning: 1, cacheRead: 2, cacheWrite: 0 },
  costUsd: 0.01, costSource: 'assistant_message' as const,
  costKind: 'reported_or_estimated' as const, finish: 'stop',
  errorType: null, errorStatus: null, fieldHash: id
});

type Counts = Record<string, number>;
function spyContext(store: Store): { ctx: ApiContext; counts: Counts } {
  const counts: Counts = {};
  const wrap = (name: string) => {
    counts[name] = 0;
    const original = (store as any)[name].bind(store);
    (store as any)[name] = (...args: any[]) => { counts[name] += 1; return original(...args); };
  };
  for (const name of ['allSteps', 'sessionSnapshot', 'allSessions', 'allTools', 'userBoundaries',
    'compactionUsage', 'retries', 'executionEvents', 'getChain', 'knownSessionIds', 'recentSessions',
    'aggregateVersion']) wrap(name);
  const ctx: ApiContext = {
    store, source: { sourceId: 'src', generationValue: 1, changed: false } as any,
    live: { watch: () => {} } as any,
    backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
    localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
  };
  return { ctx, counts };
}

function setup(populated: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-route-branch-'));
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  if (populated) {
    store.upsertSession('src', snap('ses_root', null, 1), 1, 1);
    store.upsertSession('src', snap('ses_child', 'ses_root', 1), 1, 1);
    store.commitFinalStep('src', step('msg_a'), [], null, 1, () => 1);
    store.commitFinalStep('src', step('msg_b', 'ses_child'), [], null, 1, () => 1);
  }
  return { dir, store };
}

describe('API route branching', () => {
  it('summary loads no boundaries, tools-only collections for occupancy, and no tree state', () => {
    const { dir, store } = setup(true);
    const { ctx, counts } = spyContext(store);
    try {
      const response = handleApi('GET', '/v1/session/ses_root', new URLSearchParams('scope=tree'), ctx) as any;
      expect(response.ok).toBe(true);
      expect(counts.userBoundaries).toBe(0); // no turns on summary
      expect(counts.allTools).toBeGreaterThan(0); // tool occupancy is summary data
      expect(counts.compactionUsage).toBeGreaterThan(0);
      expect(counts.allSteps).toBeGreaterThan(0);
      expect(response.data.latestSteps.map((s: any) => s.messageId)).toEqual(['msg_a', 'msg_b']);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('/steps loads boundaries but no tools, retries, executions or compactions', () => {
    const { dir, store } = setup(true);
    const { ctx, counts } = spyContext(store);
    try {
      const response = handleApi('GET', '/v1/session/ses_root/steps', new URLSearchParams('scope=tree&limit=20'), ctx) as any;
      expect(response.ok).toBe(true);
      expect((response.data.items as any[]).length).toBe(2);
      expect(counts.userBoundaries).toBeGreaterThan(0);
      expect(counts.allTools).toBe(0);
      expect(counts.retries).toBe(0);
      expect(counts.executionEvents).toBe(0);
      expect(counts.compactionUsage).toBe(0);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('/tree loads tree state (steps/executions/tools) but not boundaries or compactions', () => {
    const { dir, store } = setup(true);
    const { ctx, counts } = spyContext(store);
    try {
      const response = handleApi('GET', '/v1/session/ses_root/tree', new URLSearchParams('scope=tree&limit=20'), ctx) as any;
      expect(response.ok).toBe(true);
      expect((response.data.items as any[]).length).toBe(2);
      expect(counts.allSteps).toBeGreaterThan(0);
      expect(counts.executionEvents).toBeGreaterThan(0);
      expect(counts.allTools).toBeGreaterThan(0);
      expect(counts.userBoundaries).toBe(0);
      expect(counts.compactionUsage).toBe(0);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('breakdowns load only selected-kind data', () => {
    const { dir, store } = setup(true);
    try {
      for (const [kind, expected] of [
        ['agents', 'allSteps'], ['tools', 'allTools'], ['failures', 'retries']
      ] as const) {
        const { ctx, counts } = spyContext(store);
        const response = handleApi('GET', '/v1/session/ses_root/breakdowns',
          new URLSearchParams(`scope=tree&kind=${kind}&limit=20`), ctx) as any;
        expect(response.ok).toBe(true);
        expect(counts[expected]).toBeGreaterThan(0);
        if (kind === 'agents') {
          expect(counts.allTools).toBe(0);
          expect(counts.retries).toBe(0);
        }
      }
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('empty own and tree routes return equivalent, valid empty pages', () => {
    const { dir, store } = setup(false);
    const { ctx } = spyContext(store);
    try {
      for (const scope of ['own', 'tree'] as const) {
        const summary = handleApi('GET', '/v1/session/ses_root', new URLSearchParams(`scope=${scope}`), ctx) as any;
        expect(summary.ok).toBe(true);
        expect(summary.data.latestSteps).toEqual([]);
        expect(summary.data.indexedSteps).toBe(0);
        for (const suffix of ['steps', 'tree', 'breakdowns']) {
          const page = handleApi('GET', `/v1/session/ses_root/${suffix}`,
            new URLSearchParams(`scope=${scope}`), ctx) as any;
          expect(page.ok).toBe(true);
          expect(page.data.items).toEqual([]);
          expect(page.data.nextCursor).toBeNull();
          expect(page.data.overflowCount).toBe(0);
        }
      }
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('DTO key shapes are identical across own and tree for populated data', () => {
    const { dir, store } = setup(true);
    const { ctx } = spyContext(store);
    try {
      for (const suffix of ['steps', 'tree', 'breakdowns']) {
        const own = handleApi('GET', `/v1/session/ses_root/${suffix}`,
          new URLSearchParams('scope=own&limit=20'), ctx) as any;
        const tree = handleApi('GET', `/v1/session/ses_root/${suffix}`,
          new URLSearchParams('scope=tree&limit=20'), ctx) as any;
        expect(own.ok).toBe(true);
        expect(tree.ok).toBe(true);
        expect(Object.keys(own.data).sort()).toEqual(Object.keys(tree.data).sort());
        if (own.data.items.length && tree.data.items.length) {
          expect(Object.keys(own.data.items[0]).sort()).toEqual(Object.keys(tree.data.items[0]).sort());
        }
      }
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

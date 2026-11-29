import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { LiveCapture } from '../../src/service/live';
import { Backfill } from '../../src/service/backfill';

const assistantMessage = {
  id: 'msg_live', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
  cost: 0.01, finish: 'stop',
  tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 30, write: 10 } },
  time: { created: 1000, firstToken: 1050, streamed: 1200, completed: 1300 }
};

describe('global cursor invalidation', () => {
  it('bumps the global revision atomically with a live final-step commit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cursor-live-'));
    const store = new Store(dir);
    try {
      const source = new SourceState(store);
      const before = store.aggregateVersion('global');
      const client = { get: async () => assistantMessage } as any;
      const live = new LiveCapture(client, store, source, { onSessionChanged: () => {}, onReconcile: () => {} });
      await (live as any).fetchAndCommit(source.capture(), 'ses_live', 'msg_live', `${source.sourceId}:ses_live:msg_live`);
      expect(store.hasStep(source.sourceId, 'ses_live', 'msg_live')).toBe(true);
      expect(store.aggregateVersion('global')).toBe(before + 1);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('bumps the global revision when a source generation changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cursor-source-'));
    const store = new Store(dir);
    try {
      const source = new SourceState(store);
      const before = store.aggregateVersion('global');
      source.bump();
      expect(store.aggregateVersion('global')).toBe(before + 1);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('invalidates cursors on restart generation resolution', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cursor-restart-'));
    const store = new Store(dir);
    try {
      const first = new SourceState(store);
      const generationAfterFirst = first.generationValue;
      const before = store.aggregateVersion('global');
      const restarted = new SourceState(store);
      expect(restarted.generationValue).toBe(generationAfterFirst + 1);
      expect(store.aggregateVersion('global')).toBe(before + 1);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('rolls back a discovery upsert when the global bump fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cursor-atomic-'));
    class FailingStore extends Store {
      override bumpAggregate(key: string): number {
        if (key === 'global') throw new Error('forced global bump failure');
        return super.bumpAggregate(key);
      }
    }
    const failing = new FailingStore(dir);
    const snapshot = {
      sessionId: 'ses_discover', parentId: null, projectId: null, createdAt: 1, activityAt: 1000,
      archived: 0, deleted: 0, historyState: 'recent', indexedCount: 0,
      oldestIndexedAt: null, newestIndexedAt: null, costUsd: null, input: null, output: null,
      reasoning: null, cacheRead: null, cacheWrite: null, observedAt: null
    };
    const globalBefore = failing.getMeta('aggregate:global');
    expect(() => failing.commitDiscoveryMembership('src', snapshot, 1, 1, true, () => 1)).toThrow(/forced global bump failure/);
    failing.close();
    const fresh = new Store(dir);
    try {
      expect(fresh.sessionSnapshot('ses_discover')).toBeNull();
      expect(fresh.getMeta('aggregate:global')).toBe(globalBefore);
    } finally { fresh.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('bumps the global revision on discovery-only tree membership changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cursor-discover-'));
    const store = new Store(dir);
    try {
      const source = new SourceState(store);
      const client = {
        get: async (route: string) => {
          if (route === '/api/session/ses_root') return { id: 'ses_root', parentID: null, time: { created: 1, updated: 2 } };
          if (route.startsWith('/api/session?parentID=ses_root')) {
            return { data: [{ id: 'ses_child', parentID: 'ses_root', time: { created: 1, updated: 2 } }], cursor: { next: null } };
          }
          return { data: [], cursor: { next: null } };
        }
      } as any;
      const backfill = new Backfill(client, store, source, () => {});
      const before = store.aggregateVersion('global');
      const nodes = await (backfill as any).discover('ses_root', source.capture(),
        (backfill as any).token('probe'), 'probe', 'tree');
      expect(nodes.some((node: { id: string }) => node.id === 'ses_child')).toBe(true);
      expect(store.sessionSnapshot('ses_child')).not.toBeNull();
      expect(store.aggregateVersion('global')).toBeGreaterThan(before);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('counts an inherited tombstone transition as a membership change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cursor-tombstone-'));
    const store = new Store(dir);
    try {
      const source = new SourceState(store);
      store.tombstoneTree(source.sourceId, 'ses_root', source.capture(), () => source.capture());
      const client = {
        get: async (route: string) => {
          if (route === '/api/session/ses_root') return { id: 'ses_root', parentID: null, time: { created: 1, updated: 2 } };
          if (route.startsWith('/api/session?parentID=ses_root')) {
            return { data: [{ id: 'ses_child', parentID: 'ses_root', time: { created: 1, updated: 2 } }], cursor: { next: null } };
          }
          return { data: [], cursor: { next: null } };
        }
      } as any;
      const backfill = new Backfill(client, store, source, () => {});
      const before = store.aggregateVersion('global');
      await (backfill as any).discover('ses_root', source.capture(),
        (backfill as any).token('probe'), 'probe', 'tree');
      expect(store.sessionSnapshot('ses_child')?.deleted).toBe(1);
      expect(store.aggregateVersion('global')).toBeGreaterThan(before);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

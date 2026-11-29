import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store, type SessionSnapshot } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { Emitter } from '../../src/service/emit';
import { handleApi, type ApiContext } from '../../src/service/api';
import type { ServiceEnv } from '../../src/service/env';

const snap = (overrides: Partial<SessionSnapshot>): SessionSnapshot => ({
  sessionId: 'ses_x', parentId: null, projectId: 'p', createdAt: 1, activityAt: 1000,
  archived: 0, deleted: 0, historyState: 'partial', indexedCount: 0,
  oldestIndexedAt: null, newestIndexedAt: null, liveCaptureStart: null,
  costUsd: null, input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null,
  observedAt: null, metadataObservedAt: null, ...overrides
});

function context(store: Store, source: SourceState): ApiContext {
  return {
    store, source: source as any, live: {} as any,
    backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
    localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
  };
}

describe('Pass 7 — picker, tree revision and hint coalescing', () => {
  it('shows roots and known orphans only, excluding descendants and deleted rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p7-picker-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap({ sessionId: 'ses_root' }), 1);
      store.upsertSession('src', snap({ sessionId: 'ses_child', parentId: 'ses_root' }), 1);
      store.upsertSession('src', snap({ sessionId: 'ses_orphan', parentId: 'ses_missing' }), 1);
      store.upsertSession('src', snap({ sessionId: 'ses_deleted', deleted: 1 }), 1);
      const source = new SourceState(store);
      const page = (handleApi('GET', '/v1/sessions', new URLSearchParams('limit=20'), context(store, source)) as any).data;
      const ids = page.items.map((item: any) => item.sessionId).sort();
      expect(ids).toEqual(['ses_orphan', 'ses_root']);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('uses the global revision when a member update outranks its own version', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p7-revision-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap({ sessionId: 'ses_root' }), 1);
      store.upsertSession('src', snap({ sessionId: 'ses_child', parentId: 'ses_root' }), 1);
      store.bumpAggregate('ses_child'); // low member version
      for (let i = 0; i < 4; i += 1) store.bumpAggregate('global'); // other members changed
      const source = new SourceState(store);
      const summary = (handleApi('GET', '/v1/session/ses_root', new URLSearchParams('scope=tree'), context(store, source)) as any).data;
      expect(summary.aggregateVersion).toBe(store.aggregateVersion('global'));
      expect(summary.aggregateVersion).toBeGreaterThan(store.aggregateVersion('ses_child'));
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('coalesces multiple child updates into one root hint per second', () => {
    const env: ServiceEnv = {
      port: 9, token: 't', dataDir: 'unused',
      opencodeUrl: 'http://127.0.0.1:9', callbackUrl: 'http://127.0.0.1:9'
    };
    const emitted: any[] = [];
    const emitter = new Emitter(
      env,
      (id) => id === 'ses_child' || id === 'ses_child2' ? 'ses_root' : id,
      (_id) => 42 // root/global revision, not the child version
    );
    (emitter as any).host.emit = async (_topic: string, payload: any) => { emitted.push(payload); };
    emitter.hint('ses_child', 5);
    emitter.hint('ses_child2', 6);
    expect(emitted).toEqual([{ sessionId: 'ses_root', aggregateVersion: 42 }]);
  });
});

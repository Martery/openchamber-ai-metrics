import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type SessionSnapshot } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { handleApi, type ApiContext } from '../../src/service/api';
import type { Page, SessionListItem } from '../../src/shared/contracts';

const snap = (id: string, parentId: string | null): SessionSnapshot => ({
  sessionId: id, parentId, projectId: 'p', createdAt: 1, activityAt: 10,
  archived: 0, deleted: 0, historyState: 'partial', indexedCount: 2,
  oldestIndexedAt: 1, newestIndexedAt: 10, costUsd: null, input: null, output: null,
  reasoning: null, cacheRead: null, cacheWrite: null, observedAt: null
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'oc-current-chat-'));
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  store.upsertSession('src', snap('ses_current', 'ses_parent'), 1, 1);
  store.upsertSession('src', snap('ses_parent', null), 1, 1);
  store.upsertSession('src', snap('ses_root', null), 1, 1);
  const source = new SourceState(store);
  const ctx: ApiContext = {
    store, source, live: {} as any,
    backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
    localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
  };
  return { dir, store, source, ctx };
}

describe('canonical current-chat listing', () => {
  it('places the host-current child first with a usable cursor at limit=1', () => {
    const h = setup();
    try {
      h.store.setCurrentHostSession('ses_current', h.source.sourceId);
      const first = handleApi('GET', '/v1/sessions', new URLSearchParams('limit=1'), h.ctx) as any;
      const page = first.data as Page<SessionListItem>;
      expect(page.items).toHaveLength(1);
      expect(page.items[0].sessionId).toBe('ses_current');
      expect(page.items[0].isCurrent).toBe(true);
      expect(page.nextCursor).not.toBeNull();
      const second = handleApi('GET', '/v1/sessions',
        new URLSearchParams(`limit=1&cursor=${encodeURIComponent(page.nextCursor!)}`), h.ctx) as any;
      const nextId = (second.data as Page<SessionListItem>).items[0].sessionId;
      expect(nextId).not.toBe('ses_current');
      expect(['ses_parent', 'ses_root']).toContain(nextId);
    } finally { h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('renders an undiscovered current chat as a synthetic first item with null metrics', () => {
    const h = setup();
    try {
      h.store.setCurrentHostSession('ses_undiscovered', h.source.sourceId);
      const result = handleApi('GET', '/v1/sessions', new URLSearchParams('limit=1'), h.ctx) as any;
      const item = (result.data as Page<SessionListItem>).items[0];
      expect(item.sessionId).toBe('ses_undiscovered');
      expect(item.isCurrent).toBe(true);
      expect(item.indexedSteps).toBeNull();
      expect(item.historyComplete).toBeNull();
      expect(item.archived).toBeNull();
      expect(item.deleted).toBeNull();
      expect(item.activityAt).toBeNull();
      expect(result.data.nextCursor).not.toBeNull();
    } finally { h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('rejects a pre-clear cursor after a clear bumps the source generation', () => {
    const h = setup();
    try {
      const first = handleApi('GET', '/v1/sessions', new URLSearchParams('limit=1'), h.ctx) as any;
      const cursor = first.data.nextCursor;
      expect(cursor).not.toBeNull();
      h.source.bump(); // confirmed clear bumps generation
      const after = handleApi('GET', '/v1/sessions',
        new URLSearchParams(`limit=1&cursor=${encodeURIComponent(cursor)}`), h.ctx) as any;
      // The invalid cursor restarts at the first canonical item rather than resuming.
      expect(after.data.items[0].sessionId).toBe(first.data.items[0].sessionId);
    } finally { h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('manual backfill does not change the current-session pointer', () => {
    const h = setup();
    try {
      h.store.setCurrentHostSession('ses_current', h.source.sourceId);
      const before = h.store.getCurrentHostSession(h.source.sourceId);
      const backfill = { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 },
        touch: () => {}, start: () => ({ jobId: 'j1', resumed: false }) } as any;
      const ctx = { ...h.ctx, backfill };
      handleApi('POST', '/v1/session/ses_root/backfill', new URLSearchParams(), ctx,
        { scope: 'own', mode: 'full', trigger: 'manual' });
      expect(h.store.getCurrentHostSession(h.source.sourceId)).toBe(before);
    } finally { h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });
});

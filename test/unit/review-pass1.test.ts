import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store, type SessionSnapshot } from '../../src/service/store';
import { normalizeSession } from '../../src/service/schemas';
import { sessionSnapshot } from '../../src/service/ingest';

const snap = (overrides: Partial<SessionSnapshot> = {}): SessionSnapshot => ({
  sessionId: 'ses_1', parentId: null, projectId: 'p', createdAt: 1, activityAt: null,
  archived: 0, deleted: 0, historyState: 'recent', indexedCount: 0,
  oldestIndexedAt: null, newestIndexedAt: null, liveCaptureStart: null,
  costUsd: null, input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null,
  observedAt: null, metadataObservedAt: null, ...overrides
});

describe('Pass 1 — session merge and activity', () => {
  it('merges activity null-aware, preserving explicit zero', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p1-activity-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap(), 1);
      expect(store.sessionSnapshot('ses_1')?.activityAt).toBeNull();
      store.upsertSession('src', snap({ activityAt: 0 }), 1);
      expect(store.sessionSnapshot('ses_1')?.activityAt).toBe(0);
      store.upsertSession('src', snap({ activityAt: null }), 1);
      expect(store.sessionSnapshot('ses_1')?.activityAt).toBe(0); // one null keeps known zero
      store.upsertSession('src', snap({ activityAt: 500 }), 1);
      expect(store.sessionSnapshot('ses_1')?.activityAt).toBe(500);
      store.upsertSession('src', snap({ activityAt: 200 }), 1);
      expect(store.sessionSnapshot('ses_1')?.activityAt).toBe(500); // never downgrade
      store.upsertSession('src', snap({ activityAt: 900 }), 1);
      expect(store.sessionSnapshot('ses_1')?.activityAt).toBe(900);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('replaces cumulative fields only with non-null, non-stale observations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p1-cum-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap({ observedAt: 100, costUsd: 0.03, input: 10, output: 5, reasoning: 1, cacheRead: 2, cacheWrite: 0 }), 1);
      const stale = snap({ observedAt: 50, costUsd: 99, input: 999 });
      store.upsertSession('src', stale, 1);
      expect(store.sessionSnapshot('ses_1')).toMatchObject({ costUsd: 0.03, input: 10, observedAt: 100 });
      store.upsertSession('src', snap({ observedAt: null, costUsd: 99 }), 1);
      expect(store.sessionSnapshot('ses_1')).toMatchObject({ costUsd: 0.03, observedAt: 100 });
      store.upsertSession('src', snap({ observedAt: 200, costUsd: 0.07, input: 20 }), 1);
      expect(store.sessionSnapshot('ses_1')).toMatchObject({ costUsd: 0.07, input: 20, observedAt: 200 });
      store.upsertSession('src', snap({ observedAt: 100, costUsd: 0.05 }), 1);
      expect(store.sessionSnapshot('ses_1')).toMatchObject({ costUsd: 0.07, observedAt: 200 });
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('replaces metadata fields only with strictly newer non-null timestamps; equal is first-wins', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p1-meta-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap({ parentId: 'root', projectId: 'p1', archived: 0, metadataObservedAt: 100 }), 1);
      store.upsertSession('src', snap({ parentId: 'other', projectId: 'p2', archived: 1, metadataObservedAt: 50 }), 1);
      expect(store.sessionSnapshot('ses_1')).toMatchObject({ parentId: 'root', projectId: 'p1', archived: 0 });
      store.upsertSession('src', snap({ parentId: 'other', projectId: 'p2', archived: 1, metadataObservedAt: 100 }), 1);
      expect(store.sessionSnapshot('ses_1')).toMatchObject({ parentId: 'root', projectId: 'p1', archived: 0 });
      store.upsertSession('src', snap({ parentId: otherParent(), projectId: 'p2', archived: 1, metadataObservedAt: 200 }), 1);
      expect(store.sessionSnapshot('ses_1')).toMatchObject({ parentId: 'new-root', projectId: 'p2', archived: 1, metadataObservedAt: 200 });
      store.upsertSession('src', snap({ parentId: null, projectId: null, metadataObservedAt: null }), 1);
      expect(store.sessionSnapshot('ses_1')).toMatchObject({ parentId: 'new-root', projectId: 'p2' });
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps retention null-safe and updates activity only through generation-checked events', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p1-retention-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', snap({ sessionId: 'ses_unknown', activityAt: null }), 1);
      store.upsertSession('src', snap({ sessionId: 'ses_old', activityAt: 100 }), 1);
      expect(store.applyRetention(1)).toBe(1);
      expect(store.sessionSnapshot('ses_old')).toBeNull();
      expect(store.sessionSnapshot('ses_unknown')).not.toBeNull(); // null activity is never aged out

      store.upsertSession('src', snap({ sessionId: 'ses_touch', activityAt: null }), 1);
      expect(store.touchActivity('src', 'ses_touch', 250, 1, () => 1)).toBe(true);
      expect(store.sessionSnapshot('ses_touch')?.activityAt).toBe(250);
      expect(store.touchActivity('src', 'ses_touch', 300, 1, () => 2)).toBe(false);
      expect(store.sessionSnapshot('ses_touch')?.activityAt).toBe(250);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('never fabricates metadata timestamps or activity from compaction/system roles', () => {
    const noTime = normalizeSession({ id: 'ses_x', type: 'session' });
    expect(noTime?.metadataObservedAt).toBeNull();
    expect(noTime?.observedAt).toBeNull();
    expect(sessionSnapshot({ id: 'ses_x', time: { created: 5 } })?.activityAt).toBeNull();
  });
});

function otherParent(): string { return 'new-root'; }

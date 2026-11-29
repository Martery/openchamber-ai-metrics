import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store, type SessionSnapshot } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { LiveCapture } from '../../src/service/live';
import { normalizeEvent } from '../../src/service/schemas';

const base = (overrides: Partial<SessionSnapshot> = {}): SessionSnapshot => ({
  sessionId: 'ses_gap', parentId: null, projectId: null, createdAt: 1, activityAt: null,
  archived: 0, deleted: 0, historyState: 'complete', indexedCount: 0,
  oldestIndexedAt: null, newestIndexedAt: null, liveCaptureStart: null,
  costUsd: null, input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null,
  observedAt: null, metadataObservedAt: null, ...overrides
});

function setup(dir: string) {
  const store = new Store(dir);
  const source = new SourceState(store);
  return { store, source };
}
const hooks = { onSessionChanged: () => {}, onReconcile: () => {} };

describe('Review gaps 1–6', () => {
  it('gap 1: stale/equal metadata with stored null keeps the stored null', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-gap1-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.upsertSession('src', base({ metadataObservedAt: 100 }), 1);
      store.upsertSession('src', base({ parentId: 'new-root', projectId: 'p2', metadataObservedAt: 50 }), 1);
      expect(store.sessionSnapshot('ses_gap')).toMatchObject({ parentId: null, projectId: null });
      store.upsertSession('src', base({ parentId: 'new-root', projectId: 'p2', metadataObservedAt: 100 }), 1);
      expect(store.sessionSnapshot('ses_gap')).toMatchObject({ parentId: null, projectId: null });
      store.upsertSession('src', base({ parentId: 'new-root', projectId: 'p2', metadataObservedAt: 200 }), 1);
      expect(store.sessionSnapshot('ses_gap')).toMatchObject({ parentId: 'new-root', projectId: 'p2' });
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('gap 2: an event without time keeps at:null and never fabricates activity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-gap2-'));
    const { store, source } = setup(dir);
    try {
      const event = normalizeEvent({ type: 'session.execution.started', sessionID: 'ses_gap' });
      expect(event?.at).toBeNull();
      store.upsertSession(source.sourceId, base({ sessionId: 'ses_gap' }), source.capture(), source.capture());
      const live = new LiveCapture({} as any, store, source, hooks);
      const frame = `event: session.execution.started\ndata: ${JSON.stringify({ sessionID: 'ses_gap' })}\n\n`;
      (live as any).handleFrame(frame, source.capture(), source.sourceId);
      expect(store.sessionSnapshot('ses_gap')?.activityAt).toBeNull();
      expect(store.executionEvents('ses_gap')).toHaveLength(0); // not a persisted live event type
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('gap 3: frames buffered before source resolution are discarded after rotation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-gap3-'));
    const { store, source } = setup(dir);
    try {
      source.registerStable(['a'], ['p1']);
      const oldId = source.sourceId;
      const oldGen = source.capture();
      const live = new LiveCapture({} as any, store, source, hooks);
      live.pauseFrames();
      const frame = `event: session.retry.scheduled\ndata: ${JSON.stringify({ id: 'ev_before', sessionID: 'ses_gap', time: 500 })}\n\n`;
      live.enqueueFrame(frame, oldGen, oldId);
      source.registerStable(['b'], ['p2']); // rotation before resolution completes
      live.resumeFrames();
      expect(store.retries('ses_gap')).toHaveLength(0);
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('gap 4: rotation clears transient state and retires old-source jobs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-gap4-'));
    const { store, source } = setup(dir);
    try {
      source.registerStable(['a'], ['p1']);
      const oldId = source.sourceId;
      store.saveJob({ jobId: 'old', sessionId: 'ses_gap', scope: 'own', mode: 'full',
        state: 'running', currentSession: null, pagesCommitted: 0, errorClass: null, updatedAt: Date.now() });
      const live = new LiveCapture({} as any, store, source, hooks);
      (live as any).dirty.add('ses_gap');
      (live as any).resyncRequired.add('ses_gap');
      live.watch('ses_gap');
      (live as any).lastSafety.set('ses_gap', Date.now());
      (live as any).resyncRetryCounts.set('ses_gap', 2);
      source.registerStable(['b'], ['p2']);
      live.stop();
      (live as any).clearRotationState();
      expect(live.dirtySessions).toEqual([]);
      expect(live.resyncSessions).toEqual([]);
      expect(live.watchedSessions).toEqual([]);
      expect((live as any).lastSafety.size).toBe(0);
      expect((live as any).resyncRetryCounts.size).toBe(0);
      expect(store.getJob('old')).toBeNull();
      expect(store.db.prepare('SELECT state, error_class FROM jobs WHERE job_id=? AND source_id=?').get('old', oldId))
        .toMatchObject({ state: 'paused', error_class: 'SOURCE_ROTATED' });
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('gap 5: rotation during the final-message fallback never rewrites new-source history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-gap5-'));
    const { store, source } = setup(dir);
    try {
      source.registerStable(['a'], ['p1']);
      const capturedId = source.sourceId;
      const capturedGen = source.capture();
      let rotated = false;
      const client: any = {
        get: async (route: string) => {
          if (route.includes('/message/')) throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' });
          if (!rotated) { rotated = true; source.registerStable(['b'], ['p2']); }
          return { data: [{ id: 'other_message' }], cursor: { next: null } };
        }
      };
      store.upsertSession(source.sourceId, base({ sessionId: 'ses_gap' }), source.capture(), source.capture());
      const live = new LiveCapture(client, store, source, hooks);
      const result = await (live as any).readFinalMessage('ses_gap', 'wanted', capturedGen, capturedId);
      expect(result).toBeNull();
      expect(source.sourceId).not.toBe(capturedId);
      // Under the new source no session row was created or modified by the stale fallback.
      expect(store.sessionSnapshot('ses_gap')).toBeNull();
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('gap 6a: a 250-page fallback finds the target without a page cap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-gap6a-'));
    const { store, source } = setup(dir);
    try {
      const client: any = {
        get: async (route: string) => {
          if (route.includes('/message/')) throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' });
          const url = new URL(route, 'http://127.0.0.1');
          const cursor = url.searchParams.get('cursor');
          const page = cursor ? Number(cursor.replace(/\D/g, '')) : 0;
          return {
            data: [{ id: `target_${page}` }],
            cursor: { next: page + 1 >= 250 ? null : `p${page + 1}` }
          };
        }
      };
      const live = new LiveCapture(client, store, source, hooks);
      const found = await (live as any).readFinalMessage('ses_gap', 'target_249', source.capture(), source.sourceId);
      expect(found).toEqual({ id: 'target_249' });
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('null-time/null-ID events keep distinct local observation identities', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-gap-nullids-'));
    const { store, source } = setup(dir);
    try {
      const live = new LiveCapture({} as any, store, source, hooks);
      const frame = `event: session.retry.scheduled\ndata: ${JSON.stringify({ sessionID: 'ses_gap' })}\n\n`;
      for (let i = 0; i < 3; i += 1) (live as any).handleFrame(frame, source.capture(), source.sourceId);
      const retries = store.retries('ses_gap');
      expect(retries).toHaveLength(3);
      expect(new Set(retries.map((row) => row.eventId ?? row.recordId)).size).toBe(3);
      expect(retries.every((row) => row.scheduledAt === null)).toBe(true);
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('a LiveCapture restart cannot reuse local IDs under the same source_id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-gap-restart-ids-'));
    const { store, source } = setup(dir);
    try {
      const frame = `event: session.retry.scheduled\ndata: ${JSON.stringify({ sessionID: 'ses_gap' })}\n\n`;
      const first = new LiveCapture({} as any, store, source, hooks);
      (first as any).handleFrame(frame, source.capture(), source.sourceId);
      first.stop();
      const second = new LiveCapture({} as any, store, source, hooks);
      (second as any).handleFrame(frame, source.capture(), source.sourceId);
      second.stop();
      const retries = store.retries('ses_gap');
      expect(retries).toHaveLength(2); // not swallowed by INSERT OR IGNORE
      expect(new Set(retries.map((row) => row.recordId)).size).toBe(2);
      expect(source.sourceId).toBe(store.getMeta('source_id'));
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('clearRotationState resets source-scoped first-commit and reconnect retries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-gap-reset-'));
    const { store, source } = setup(dir);
    try {
      const live = new LiveCapture({} as any, store, source, hooks);
      (live as any).firstCommitSeen = true;
      (live as any).retries = 4;
      (live as any).dirty.add('ses_gap');
      (live as any).resyncRequired.add('ses_gap');
      (live as any).clearRotationState();
      expect((live as any).firstCommitSeen).toBe(false);
      expect((live as any).retries).toBe(0);
      expect(live.dirtySessions).toEqual([]);
      expect(live.resyncSessions).toEqual([]);
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('gap 6b: a self-loop cursor advances to every page size without false completion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-gap6b-'));
    const { store, source } = setup(dir);
    try {
      const limits: string[] = [];
      const client: any = {
        get: async (route: string) => {
          if (route.includes('/message/')) throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' });
          const url = new URL(route, 'http://127.0.0.1');
          limits.push(url.searchParams.get('limit') ?? '?');
          return { data: [{ id: 'not_the_target' }], cursor: { next: 'p1' } };
        }
      };
      store.upsertSession(source.sourceId, base({ sessionId: 'ses_gap' }), source.capture(), source.capture());
      const live = new LiveCapture(client, store, source, hooks);
      const found = await (live as any).readFinalMessage('ses_gap', 'target', source.capture(), source.sourceId);
      expect(found).toBeNull();
      expect(new Set(limits)).toEqual(new Set(['50', '10', '1']));
      expect(limits.length).toBeGreaterThanOrEqual(6); // each limit sees the self-loop before advancing
      expect(store.sessionSnapshot('ses_gap')?.historyState).toBe('partial');
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store, hashFields, type SessionSnapshot } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { LiveCapture } from '../../src/service/live';
import { handleApi, type ApiContext } from '../../src/service/api';

const snap = (id: string): SessionSnapshot => ({
  sessionId: id, parentId: null, projectId: 'p', createdAt: 1, activityAt: 10,
  archived: 0, deleted: 0, historyState: 'partial', indexedCount: 0,
  oldestIndexedAt: null, newestIndexedAt: null, liveCaptureStart: null,
  costUsd: null, input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null,
  observedAt: null, metadataObservedAt: null
});
const step = (id: string) => ({
  messageId: id, sessionId: 'ses_m', turnId: null, agent: 'build',
  providerId: 'opencode', modelId: 'm', modelVariant: null,
  timing: { created: 100, firstToken: 150, streamed: 200, completed: 260 },
  tokens: { input: 10, output: 4, reasoning: 1, cacheRead: 2, cacheWrite: 0 },
  costUsd: 0.01, costSource: 'assistant_message' as const, costKind: 'reported_or_estimated' as const,
  finish: 'stop', errorType: null, errorStatus: null, fieldHash: hashFields(id)
});

function setup(dir: string) {
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  const source = new SourceState(store);
  const ctx: ApiContext = {
    store, source: source as any, live: {} as any,
    backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
    localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
  };
  return { store, source, ctx };
}

describe('memory fix: statements, DTO equivalence and bounded state', () => {
  it('prepared-statement count stops growing across 240 populated summary reads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-mem-stmts-'));
    const { store, ctx } = setup(dir);
    try {
      store.upsertSession('src', snap('ses_m'), 1);
      for (let i = 0; i < 5; i += 1) store.commitFinalStep('src', step(`msg_${i}`), [], null, 1, () => 1);
      handleApi('GET', '/v1/session/ses_m', new URLSearchParams('scope=own'), ctx);
      const warm = store.preparedStatementCount;
      for (let i = 0; i < 240; i += 1) {
        handleApi('GET', '/v1/session/ses_m', new URLSearchParams('scope=own'), ctx);
      }
      expect(store.preparedStatementCount).toBe(warm);
      expect(warm).toBeLessThanOrEqual(30); // fixed statements only, no raw-row/DTO cache
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('step DTOs are equivalent across pages and omit all-null eventTokens', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-mem-dto-'));
    const { store, ctx } = setup(dir);
    try {
      store.upsertSession('src', snap('ses_m'), 1);
      for (let i = 0; i < 30; i += 1) store.commitFinalStep('src', step(`msg_${i}`), [], null, 1, () => 1);
      const first = (handleApi('GET', '/v1/session/ses_m/steps', new URLSearchParams('scope=own&limit=20'), ctx) as any).data;
      const second = (handleApi('GET', '/v1/session/ses_m/steps',
        new URLSearchParams(`scope=own&limit=20&cursor=${encodeURIComponent(first.nextCursor)}`), ctx) as any).data;
      expect(first.items).toHaveLength(20);
      expect(second.items).toHaveLength(10);
      expect(new Set([...first.items, ...second.items].map((item: any) => item.messageId)).size).toBe(30);
      expect(Object.keys(first.items[0]).sort()).toEqual(Object.keys(second.items[0]).sort());
      expect(first.items.some((item: any) => 'eventTokens' in item)).toBe(false);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('bounds completed-read dedupe and keeps partial rows upgradeable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-mem-dedupe-'));
    const { store, source } = setup(dir);
    try {
      const live = new LiveCapture({ acquireSlot: async () => () => {}, get: async () => ({}) } as any, store, source,
        { onSessionChanged: () => {}, onReconcile: () => {} });
      for (let i = 0; i < 700; i += 1) (live as any).markReadCompleted(`k_${i}`);
      expect((live as any).completedReads.size).toBeLessThanOrEqual(512);

      store.upsertSession(source.sourceId, snap('ses_p'), source.capture(), source.capture());
      store.commitFinalStep(source.sourceId, {
        ...step('msg_partial'), sessionId: 'ses_p', errorType: null, outcome: 'timing_unavailable',
        persistence: 'partial', eventAt: 500, fieldHash: 'partial-hash'
      }, [], null, source.capture(), () => source.capture());
      expect(store.isPartialStep(source.sourceId, 'ses_p', 'msg_partial')).toBe(true);
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('bounds paused SSE frames and marks a resync requirement on overflow', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-mem-frames-'));
    const { store, source } = setup(dir);
    try {
      const live = new LiveCapture({ acquireSlot: async () => () => {}, get: async () => ({}) } as any, store, source,
        { onSessionChanged: () => {}, onReconcile: () => {} });
      live.watch('ses_watched');
      live.pauseFrames();
      for (let i = 0; i < 300; i += 1) live.enqueueFrame(`event: session.status\ndata: {"sessionID":"ses_watched","n":${i}}\n\n`, source.capture(), source.sourceId);
      expect((live as any).pausedFrames.length).toBeLessThanOrEqual(256);
      expect(live.resyncSessions).toContain('ses_watched');
      expect(live.eventGapCount).toBeGreaterThan(0);
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

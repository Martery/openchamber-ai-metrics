import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { LiveCapture } from '../../src/service/live';
import { decodeCursor, encodeCursor } from '../../src/shared/cursors';
import type { StepMetrics } from '../../src/shared/contracts';

const step = (id: string): StepMetrics => ({
  messageId: id, sessionId: 'ses_old', turnId: null, agent: 'build',
  providerId: 'opencode', modelId: 'm', modelVariant: null,
  timing: { created: 100, firstToken: 150, streamed: 200, completed: 300 },
  tokens: { input: 10, output: 4, reasoning: 1, cacheRead: 2, cacheWrite: 0 },
  costUsd: 0.01, costSource: 'assistant_message', costKind: 'reported_or_estimated',
  finish: 'stop', errorType: null, errorStatus: null, fieldHash: id
});

describe('Pass 2 — source namespace rotation', () => {
  it('rotates on anchor/project mismatch, keeps old rows separate and invalidates cursors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p2-rotate-'));
    const store = new Store(dir);
    try {
      const source = new SourceState(store);
      expect(source.registerStable(['a', 'b'], ['p1'])).toBe(false);
      const oldId = source.sourceId;
      const oldGen = source.capture();
      const oldRevision = store.aggregateVersion('global');
      store.commitBackfillPage(oldId, [{ step: step('msg_old'), tools: [] }], 'ses_old', oldGen, () => source.capture());
      expect(store.allSteps('ses_old')).toHaveLength(1);

      expect(source.registerStable(['x', 'y'], ['p2'])).toBe(true);
      expect(source.sourceId).not.toBe(oldId);
      expect(source.capture()).toBeGreaterThan(oldGen);
      expect(store.aggregateVersion('global')).toBeGreaterThan(oldRevision);
      expect(store.getMeta('source_id')).toBe(source.sourceId);
      // Old namespace records still exist, but are not blended into the new view.
      expect(store.allSteps('ses_old')).toHaveLength(0);
      const oldRows = store.db.prepare('SELECT COUNT(*) AS n FROM steps WHERE source_id=?').get(oldId) as { n: number };
      expect(oldRows.n).toBe(1);
      const sources = store.db.prepare('SELECT COUNT(*) AS n FROM sources').get() as { n: number };
      expect(sources.n).toBeGreaterThanOrEqual(2);

      const oldCursor = encodeCursor({
        sourceId: oldId, kind: 'steps', scope: 'own', revision: '0', sourceGeneration: '1', settings: '{}', cursor: 'msg_old'
      });
      expect(decodeCursor(oldCursor, {
        sourceId: source.sourceId, kind: 'steps', scope: 'own', revision: '0', sourceGeneration: '2', settings: '{}'
      })).toBeNull();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('reuses the rotated namespace on restart with the same anchors/projects', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p2-restart-'));
    const store = new Store(dir);
    try {
      const first = new SourceState(store);
      first.registerStable(['a', 'b'], ['p1']);
      first.registerStable(['x', 'y'], ['p2']); // rotate
      const rotatedId = first.sourceId;
      const restarted = new SourceState(store);
      expect(restarted.sourceId).toBe(rotatedId);
      expect(restarted.registerStable(['x', 'y'], ['p2'])).toBe(false);
      expect(restarted.sourceId).toBe(rotatedId);
      expect(restarted.capture()).toBeGreaterThanOrEqual(first.capture());
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('prevents old jobs/chains/reads from committing after rotation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p2-stale-'));
    const store = new Store(dir);
    try {
      const source = new SourceState(store);
      source.registerStable(['a', 'b'], ['p1']);
      const oldId = source.sourceId;
      const oldGen = source.capture();
      store.saveJob({ jobId: 'old-job', sessionId: 'ses_old', scope: 'own', mode: 'full',
        state: 'running', currentSession: null, pagesCommitted: 0, errorClass: null, updatedAt: Date.now() });
      store.saveChain({ sessionId: 'ses_old', chainId: 'messages:full', cursor: 'c1',
        filtersJson: '{}', complete: false, updatedAt: Date.now() });
      source.registerStable(['x', 'y'], ['p2']);
      const newGen = source.capture();

      expect(store.getJob('old-job')).toBeNull();
      expect(store.activeJobs()).toHaveLength(0);
      expect(store.getChain('ses_old', 'messages:full')).toBeNull();
      expect(store.commitBackfillPage(oldId, [{ step: step('msg_stale'), tools: [] }],
        'ses_old', oldGen, () => newGen)).toBe(false);
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM steps WHERE source_id=?').get(oldId)).toMatchObject({ n: 0 });
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects stale stream frames before any persistence or hint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-p2-frame-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      const source = new SourceState(store);
      let hints = 0;
      const live = new LiveCapture({ baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {}, get: async () => ({}) } as any,
        store, source, { onSessionChanged: () => { hints += 1; }, onReconcile: () => {} });
      source.registerStable(['a'], ['p1']);
      const oldId = source.sourceId;
      const oldGen = source.capture();
      source.registerStable(['b'], ['p2']); // rotate
      const frame = `event: session.retry.scheduled\ndata: ${JSON.stringify({ sessionID: 'ses_x', id: 'ev_old', time: 500 })}\n\n`;
      (live as any).handleFrame(frame, oldGen, oldId);
      expect(hints).toBe(0);
      expect(store.retries('ses_x')).toHaveLength(0);
      live.stop();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

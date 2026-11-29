import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { Backfill } from '../../src/service/backfill';

describe('discovery depth guard', () => {
  it('pauses incomplete with DEPTH_LIMIT for an ancestor chain deeper than 64', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-depth-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    store.upsertSession('src', {
      sessionId: 'ses_0', parentId: 'ses_1', projectId: 'p', createdAt: 1, activityAt: null,
      archived: 0, deleted: 0, historyState: 'partial', indexedCount: 0,
      oldestIndexedAt: null, newestIndexedAt: null, costUsd: null, input: null, output: null,
      reasoning: null, cacheRead: null, cacheWrite: null, observedAt: null
    }, 1, 1);
    const source = new SourceState(store);
    const client: any = {
      baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {},
      get: async (route: string) => {
        const match = /\/api\/session\/ses_(\d+)$/.exec(route);
        if (match) {
          const i = Number(match[1]);
          return { id: `ses_${i}`, parentID: i < 66 ? `ses_${i + 1}` : null,
            projectID: 'p', time: { created: 1, updated: 2 } };
        }
        return { data: [], cursor: { next: null } };
      }
    };
    const backfill = new Backfill(client, store, source, () => {});
    try {
      const { jobId } = backfill.start('ses_0', 'tree', 'full');
      const started = Date.now();
      let state = '';
      while (Date.now() - started < 8000) {
        state = backfill.getJob(jobId)?.state ?? '';
        if (['failed', 'paused', 'completed'].includes(state)) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(['failed', 'paused']).toContain(state);
      expect(backfill.getJob(jobId)?.errorClass).toBe('DEPTH_LIMIT');
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

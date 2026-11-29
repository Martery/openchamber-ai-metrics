import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { Backfill } from '../../src/service/backfill';
import { handleApi, type ApiContext } from '../../src/service/api';
import type { JobDTO, SummaryDTO } from '../../src/shared/contracts';

describe('summary backfillJob projection', () => {
  it('returns the full camelCase JobDTO from Backfill.findJobForSession', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-summary-job-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    const source = new SourceState(store);
    const client: any = { baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {}, get: async () => ({ data: [], cursor: { next: null } }) };
    const backfill = new Backfill(client, store, source, () => {});
    const expected: JobDTO = {
      jobId: 'job_full', sessionId: 'ses_test', scope: 'own', mode: 'full', trigger: 'manual',
      state: 'paused', currentSession: 'ses_child', pagesCommitted: 7, sessionsTotal: 2,
      sessionsCompleted: 1, errorClass: 'CURSOR_CYCLE', startedAt: 111, finishedAt: null, updatedAt: 222
    };
    try {
      store.saveJob({ ...expected, errorClass: 'CURSOR_CYCLE' });
      const ctx: ApiContext = {
        store, source, live: {} as any, backfill,
        localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const response = handleApi('GET', '/v1/session/ses_test', new URLSearchParams('scope=own'), ctx) as any;
      expect(response.ok).toBe(true);
      const summary = response.data as SummaryDTO;
      expect(summary.backfillJob).toEqual(expected);
      expect(Object.keys(summary.backfillJob!).sort()).toEqual(Object.keys(expected).sort());
      for (const [key, value] of Object.entries(expected)) {
        expect((summary.backfillJob as any)[key], key).toEqual(value);
      }
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

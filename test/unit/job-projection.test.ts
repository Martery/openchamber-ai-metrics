import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { handleApi, type ApiContext } from '../../src/service/api';
import type { StatusDTO } from '../../src/shared/contracts';

describe('bounded job projections', () => {
  it('bounded SQL never loads more than the 10 projected rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-jobsql-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      for (let i = 0; i < 40; i += 1) {
        store.saveJob({ jobId: `j${i}`, sessionId: `ses_${i}`, scope: 'own', mode: 'full', state: 'completed',
          trigger: 'manual', currentSession: null, pagesCommitted: 0, sessionsTotal: 0, sessionsCompleted: 0,
          errorClass: null, startedAt: 1, finishedAt: 2, updatedAt: i });
      }
      const original = store.db.prepare.bind(store.db);
      const sqls: string[] = [];
      (store.db as any).prepare = (sql: string) => { sqls.push(sql); return original(sql); };
      const listed = store.listJobs('src', 10);
      expect(listed.items).toHaveLength(10);
      expect(listed.total).toBe(40);
      expect(sqls.some((sql) => sql.includes('LIMIT ?'))).toBe(true);
      expect(sqls.some((sql) => sql.includes('COUNT(*)'))).toBe(true);
      expect(store.getJobsForSession('ses_0', 'own')).toHaveLength(1);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('GET /v1/jobs uses the shared normalized DTO and status caps jobs at 10 with overflow', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-jobs-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    const source = new SourceState(store);
    for (let i = 0; i < 12; i += 1) {
      store.saveJob({
        jobId: `j${i}`, sessionId: `ses_${i}`, scope: 'own', mode: i % 2 ? 'full' : 'recent',
        state: i < 3 ? 'running' : 'completed', trigger: i % 2 ? 'manual' : 'panel-open',
        currentSession: i === 0 ? 'ses_current' : null, pagesCommitted: i,
        sessionsTotal: 1, sessionsCompleted: 1, errorClass: null,
        startedAt: i, finishedAt: i < 3 ? null : i, updatedAt: i
      });
    }
    const ctx: ApiContext = {
      store, source, live: {} as any,
      backfill: { settings: { retentionDays: 90, includeArchived: false, backfillLimit: 50 }, touch: () => {} } as any,
      localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
    };
    try {
      const one = handleApi('GET', '/v1/jobs/j0', new URLSearchParams(), ctx) as any;
      expect(one.data).toMatchObject({ jobId: 'j0', trigger: 'panel-open', currentSession: 'ses_current',
        pagesCommitted: 0, sessionsTotal: 1, sessionsCompleted: 1, startedAt: 0, finishedAt: null,
        errorClass: null, updatedAt: 0 });

      const status = (handleApi('GET', '/v1/status', new URLSearchParams(), ctx) as any).data as StatusDTO;
      expect(status.backfillJobs).toHaveLength(10);
      expect(status.backfillJobsOverflowCount).toBe(2);
      expect(status.backfillJobs.slice(0, 3).every((job) => job.state === 'running')).toBe(true);
      const active = status.backfillJobs.filter((job) => ['queued', 'running', 'paused'].includes(job.state)).map((job) => job.updatedAt);
      const terminal = status.backfillJobs.filter((job) => !['queued', 'running', 'paused'].includes(job.state)).map((job) => job.updatedAt);
      expect(active).toEqual([...active].sort((a, b) => b - a));
      expect(terminal).toEqual([...terminal].sort((a, b) => b - a));
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/service/store';
import { migrate } from '../../src/service/migrate';

const DB = 'metrics.sqlite3';
const job = (id: string, state: string, updatedAt: number, errorClass: string | null = null) => ({
  jobId: id, sessionId: `ses_${id}`, scope: 'own' as const, mode: 'full' as const, trigger: 'manual' as const,
  state: state as any, currentSession: null, pagesCommitted: 1, sessionsTotal: 1, sessionsCompleted: 0,
  errorClass, startedAt: 0, finishedAt: null, updatedAt
});

/** Build a v6 file (v7 columns/indexes removed) with legacy job rows. */
function makeV6Fixture(dir: string, withTrigger = false) {
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  try {
    store.saveJob(job('completed', 'completed', 100, 'CURSOR_CYCLE'));
    store.saveJob(job('failed', 'failed', 200, 'EMPTY_RESPONSE'));
    store.saveJob(job('paused', 'paused', 300, 'REQUEST_FAILED'));
    store.saveJob(job('queued', 'queued', 400, null));
    // Raw legacy error strings bypass the allowlist on write.
    store.db.prepare('UPDATE jobs SET error_class=? WHERE job_id=?').run('RAW_PROVIDER_ERROR', 'failed');
    store.db.prepare('UPDATE jobs SET error_class=? WHERE job_id=?').run('NOT_FOUND', 'completed');
    store.db.exec(`
      DROP INDEX IF EXISTS idx_jobs_lane;
      DROP INDEX IF EXISTS idx_jobs_state;
      ALTER TABLE jobs DROP COLUMN trigger;
      ALTER TABLE jobs DROP COLUMN sessions_total;
      ALTER TABLE jobs DROP COLUMN sessions_completed;
      ALTER TABLE jobs DROP COLUMN started_at;
      ALTER TABLE jobs DROP COLUMN finished_at;
      PRAGMA user_version = 6;
    `);
  } finally { store.close(); }
  if (withTrigger) {
    const db = new DatabaseSync(join(dir, DB));
    db.exec(`CREATE TRIGGER fail_normalize BEFORE UPDATE OF error_class ON jobs
      BEGIN SELECT RAISE(ABORT, 'blocked'); END;`);
    db.close();
  }
}

function rawState(dir: string, v7Columns = true) {
  const db = new DatabaseSync(join(dir, DB));
  try {
    const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    const columns = (db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>).map((r) => r.name);
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>).map((r) => r.name);
    const jobs = v7Columns
      ? db.prepare('SELECT job_id, state, started_at, finished_at, error_class FROM jobs ORDER BY job_id').all() as any[]
      : db.prepare('SELECT job_id, state, error_class FROM jobs ORDER BY job_id').all() as any[];
    return { version, columns, indexes, jobs };
  } finally { db.close(); }
}

describe('schema v7 migration', () => {
  it('atomically adds columns, backfills, indexes, normalizes errors and sets user_version', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-migrate-v7-'));
    try {
      makeV6Fixture(dir);
      const store = new Store(dir);
      try {
        const state = rawState(dir);
        expect(state.version).toBe(7);
        for (const column of ['trigger', 'sessions_total', 'sessions_completed', 'started_at', 'finished_at']) {
          expect(state.columns).toContain(column);
        }
        expect(state.indexes).toContain('idx_jobs_lane');
        expect(state.indexes).toContain('idx_jobs_state');
        const byId = new Map(state.jobs.map((row) => [row.job_id, row]));
        expect(byId.get('completed')).toMatchObject({ started_at: 100, finished_at: 100, error_class: 'NOT_FOUND' });
        expect(byId.get('failed')).toMatchObject({ started_at: 200, finished_at: 200, error_class: 'BACKFILL_FAILED' });
        expect(byId.get('paused')).toMatchObject({ started_at: 300, finished_at: null, error_class: 'SOURCE_UNAVAILABLE' });
        expect(byId.get('queued')).toMatchObject({ started_at: 400, finished_at: null, error_class: null });
      } finally { store.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('is idempotent on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-migrate-v7-idem-'));
    try {
      makeV6Fixture(dir);
      const first = new Store(dir); first.close();
      const before = rawState(dir);
      const second = new Store(dir); second.close();
      expect(rawState(dir)).toEqual(before);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rolls back the entire v7 migration when error_class normalization fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-migrate-v7-rollback-'));
    try {
      makeV6Fixture(dir, true);
      const db = new DatabaseSync(join(dir, DB));
      try {
        expect(() => migrate(db)).toThrow();
        const state = rawState(dir, false);
        expect(state.version).toBe(6);
        for (const column of ['trigger', 'sessions_total', 'sessions_completed', 'started_at', 'finished_at']) {
          expect(state.columns).not.toContain(column);
        }
        expect(state.indexes).not.toContain('idx_jobs_lane');
        expect(state.indexes).not.toContain('idx_jobs_state');
      } finally { db.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

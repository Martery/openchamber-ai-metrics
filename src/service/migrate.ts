import type { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 6;

export function migrate(db: DatabaseSync): void {
  const current = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  if (current > SCHEMA_VERSION) throw new Error('database schema is newer than this build');
  if (current === SCHEMA_VERSION) return;

  if (current < 3) db.exec(`
    BEGIN;
    CREATE TABLE IF NOT EXISTS sources (
      source_id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      anchors_json TEXT NOT NULL,
      project_ids_json TEXT NOT NULL,
      generation INTEGER NOT NULL,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      source_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      parent_id TEXT,
      project_id TEXT,
      created_at INTEGER,
      activity_at INTEGER,
      archived INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0,
      history_state TEXT NOT NULL DEFAULT 'unknown',
      indexed_count INTEGER NOT NULL DEFAULT 0,
      oldest_indexed_at INTEGER,
      newest_indexed_at INTEGER,
      live_capture_start INTEGER,
      cum_cost_usd REAL,
      cum_cost_source TEXT,
      cum_cost_kind TEXT,
      cum_input INTEGER,
      cum_output INTEGER,
      cum_reasoning INTEGER,
      cum_cache_read INTEGER,
      cum_cache_write INTEGER,
      cum_observed_at INTEGER,
      metadata_observed_at INTEGER,
      field_hash TEXT,
      PRIMARY KEY (source_id, session_id)
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(source_id, parent_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_activity ON sessions(source_id, activity_at);
    CREATE TABLE IF NOT EXISTS turns (
      source_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      user_message_id TEXT,
      started_at INTEGER,
      ended_at INTEGER,
      outcome TEXT,
      partial INTEGER NOT NULL DEFAULT 0,
      field_hash TEXT,
      PRIMARY KEY (source_id, session_id, turn_id)
    );
    CREATE TABLE IF NOT EXISTS steps (
      source_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      turn_id TEXT,
      created_at INTEGER,
      first_token_at INTEGER,
      streamed_at INTEGER,
      completed_at INTEGER,
      agent_id TEXT,
      provider_id TEXT,
      model_id TEXT,
      model_variant TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      reasoning_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_write_tokens INTEGER,
      cost_usd REAL,
      cost_source TEXT,
      cost_kind TEXT,
      finish TEXT,
      error_type TEXT,
      error_status INTEGER,
      retry_attempt INTEGER,
      retry_at INTEGER,
      field_hash TEXT NOT NULL,
      PRIMARY KEY (source_id, session_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_steps_session_created ON steps(source_id, session_id, created_at);
    CREATE TABLE IF NOT EXISTS tools (
      source_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      tool_id TEXT NOT NULL,
      name TEXT,
      created_at INTEGER,
      ran_at INTEGER,
      completed_at INTEGER,
      status TEXT,
      executed INTEGER,
      error_type TEXT,
      error_status INTEGER,
      field_hash TEXT NOT NULL,
      PRIMARY KEY (source_id, session_id, message_id, tool_id)
    );
    CREATE TABLE IF NOT EXISTS sync_state (
      source_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      chain_id TEXT NOT NULL,
      cursor TEXT,
      filters_json TEXT,
      complete INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER,
      PRIMARY KEY (source_id, session_id, chain_id)
    );
    CREATE TABLE IF NOT EXISTS jobs (
      job_id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      mode TEXT NOT NULL,
      state TEXT NOT NULL,
      current_session TEXT,
      pages_committed INTEGER NOT NULL DEFAULT 0,
      error_class TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_lookup ON jobs(session_id, scope, mode);
    CREATE TABLE IF NOT EXISTS user_boundaries (
      source_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      user_message_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (source_id, session_id, user_message_id)
    );
    CREATE TABLE IF NOT EXISTS compaction_usage (
      source_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      observed_at INTEGER,
      input_tokens INTEGER,
      output_tokens INTEGER,
      reasoning_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_write_tokens INTEGER,
      cost_usd REAL,
      cost_kind TEXT,
      field_hash TEXT NOT NULL,
      PRIMARY KEY (source_id, session_id, message_id)
    );
    CREATE TABLE IF NOT EXISTS retry_events (
      source_id TEXT NOT NULL,
      record_id TEXT NOT NULL,
      event_id TEXT,
      dedupe_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      message_id TEXT,
      attempt INTEGER,
      scheduled_at INTEGER,
      error_type TEXT,
      error_status INTEGER,
      PRIMARY KEY (source_id, record_id),
      UNIQUE (source_id, dedupe_key)
    );
    CREATE TABLE IF NOT EXISTS execution_events (
      source_id TEXT NOT NULL,
      record_id TEXT NOT NULL,
      event_id TEXT,
      session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      at INTEGER,
      error_type TEXT,
      error_status INTEGER,
      PRIMARY KEY (source_id, record_id)
    );
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    PRAGMA user_version = 3;
    COMMIT;
  `);

  if (current < 4) {
    db.exec(`
      BEGIN;
      ALTER TABLE steps ADD COLUMN event_type TEXT;
      ALTER TABLE steps ADD COLUMN event_input_tokens INTEGER;
      ALTER TABLE steps ADD COLUMN event_output_tokens INTEGER;
      ALTER TABLE steps ADD COLUMN event_reasoning_tokens INTEGER;
      ALTER TABLE steps ADD COLUMN event_cache_read_tokens INTEGER;
      ALTER TABLE steps ADD COLUMN event_cache_write_tokens INTEGER;
      ALTER TABLE steps ADD COLUMN event_cost_usd REAL;
      ALTER TABLE steps ADD COLUMN event_status TEXT;
      ALTER TABLE steps ADD COLUMN outcome TEXT;
      PRAGMA user_version = 4;
      COMMIT;
    `);
  }

  if (current < 5) {
    db.exec(`
      BEGIN;
      ALTER TABLE steps ADD COLUMN persistence TEXT NOT NULL DEFAULT 'authoritative';
      -- Legacy event-derived partial rows predate the flag; restore their provenance.
      UPDATE steps SET persistence='partial'
        WHERE outcome='timing_unavailable' OR (event_type IS NOT NULL AND first_token_at IS NULL);
      PRAGMA user_version = 5;
      COMMIT;
    `);
  }

  if (current < 6) {
    db.exec(`
      BEGIN;
      ALTER TABLE steps ADD COLUMN event_at INTEGER;
      PRAGMA user_version = 6;
      COMMIT;
    `);
  }
}

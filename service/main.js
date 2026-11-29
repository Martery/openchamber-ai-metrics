"use strict";

// src/service/main.ts
var import_node_http = require("node:http");

// src/service/env.ts
function isLoopback(value) {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}
function readEnv(env = process.env) {
  const port = Number(env.OPENCHAMBER_SERVICE_PORT);
  const token = env.OPENCHAMBER_SERVICE_TOKEN;
  const dataDir = env.OPENCHAMBER_SERVICE_DATA_DIR;
  const opencodeUrl = env.OPENCHAMBER_OPENCODE_URL;
  const callbackUrl = env.OPENCHAMBER_HOST_CALLBACK_URL;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error("invalid service port");
  if (!token) throw new Error("missing service token");
  if (!dataDir) throw new Error("missing service data directory");
  if (!isLoopback(opencodeUrl)) throw new Error("OpenCode URL must be loopback http");
  if (!isLoopback(callbackUrl)) throw new Error("callback URL must be loopback http");
  return { port, token, dataDir, opencodeUrl, callbackUrl };
}

// src/service/auth.ts
var import_node_crypto = require("node:crypto");
var MAX_BODY_BYTES = 64 * 1024;
function bearerOk(req, token) {
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(token);
  return a.length === b.length && (0, import_node_crypto.timingSafeEqual)(a, b);
}
function readBody(req, onBody, onError) {
  let size = 0;
  let failed = false;
  const chunks = [];
  req.on("data", (chunk) => {
    if (failed) return;
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      failed = true;
      chunks.length = 0;
      if (typeof req.pause === "function") req.pause();
      onError("TOO_LARGE");
      setImmediate(() => {
        if (typeof req.resume === "function") req.resume();
        req.once("end", () => {
          if (typeof req.destroy === "function") req.destroy();
        });
      });
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => {
    if (failed || chunks.length === 0) {
      if (!failed) onError("EMPTY");
      return;
    }
    try {
      onBody(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      onError("MALFORMED");
    }
  });
}

// src/service/store.ts
var import_node_sqlite = require("node:sqlite");
var import_node_crypto2 = require("node:crypto");
var import_node_path = require("node:path");

// src/service/opencode.ts
var MAX_TRANSFER_BYTES = 8e6;
var INACTIVITY_MS = 2e4;
var ALLOWED = [
  /^\/api\/session$/,
  /^\/api\/session\/active$/,
  /^\/api\/session\/[^/]+$/,
  /^\/api\/session\/[^/]+\/message$/,
  /^\/api\/session\/[^/]+\/message\/[^/]+$/,
  /^\/api\/project$/
];
var TRANSPORT_ERRORS = {
  PERMISSION: "PERMISSION_REQUIRED",
  CAP_413: "CAP_EXCEEDED",
  TRANSFER_CAP: "TRANSFER_CAP_EXCEEDED",
  JSON_INACTIVITY: "JSON_INACTIVITY",
  SSE_HEADER_INACTIVITY: "SSE_HEADER_INACTIVITY",
  SSE_INACTIVITY: "SSE_INACTIVITY",
  ABORT: "ABORTED",
  REDIRECT: "REDIRECT_REFUSED",
  NETWORK: "NETWORK_ERROR",
  INVALID_RESPONSE: "INVALID_RESPONSE"
};
function classifyTransportError(error) {
  const e = error;
  if (e?.name === "AbortError" || e?.code === "ABORT_ERR" || e?.cause?.code === "ABORT_ERR") {
    return TRANSPORT_ERRORS.ABORT;
  }
  const code = e?.cause?.code ?? e?.code ?? "";
  const causeText = `${e?.cause?.message ?? ""} ${e?.message ?? ""}`;
  if (["ERR_TOO_MANY_REDIRECTS", "ERR_REDIRECT", "ERR_UNSAFE_REDIRECT", "UND_ERR_REDIRECT"].includes(code) || /redirect/i.test(causeText)) {
    return TRANSPORT_ERRORS.REDIRECT;
  }
  if (error instanceof TypeError) return TRANSPORT_ERRORS.NETWORK;
  return null;
}
var OpenCodeError = class extends Error {
  constructor(code, status = null) {
    super(code);
    this.code = code;
    this.status = status;
  }
  code;
  status;
};
var ERROR_CLASS_ALLOWLIST = [
  "PERMISSION_REQUIRED",
  "NOT_FOUND",
  "PARENT_UNAVAILABLE",
  "PARENT_CYCLE",
  "DEPTH_LIMIT",
  "CURSOR_CYCLE",
  "CAP_EXCEEDED",
  "TRANSFER_CAP_EXCEEDED",
  "SOURCE_UNAVAILABLE",
  "RATE_LIMITED",
  "NETWORK_ERROR",
  "REDIRECT_REFUSED",
  "JSON_INACTIVITY",
  "INVALID_RESPONSE",
  "ABORTED",
  "STALE_BATCH",
  "SOURCE_ROTATED",
  "SUPERSEDED_BY_FULL",
  "BACKFILL_FAILED"
];
function normalizeErrorClass(code) {
  if (code === null || code === void 0) return null;
  const value = typeof code === "string" ? code : "";
  if (value === "") return null;
  if (value === "EMPTY_RESPONSE") return TRANSPORT_ERRORS.INVALID_RESPONSE;
  if (value === "REQUEST_FAILED") return "SOURCE_UNAVAILABLE";
  if (value === "SSE_HEADER_INACTIVITY" || value === "SSE_INACTIVITY") return TRANSPORT_ERRORS.JSON_INACTIVITY;
  return ERROR_CLASS_ALLOWLIST.includes(value) ? value : "BACKFILL_FAILED";
}
async function withSemaphore(slots, task) {
  const acquire = async () => {
    if (slots.active < 2) {
      slots.active += 1;
      return;
    }
    await new Promise((resolve) => slots.waiters.push(resolve));
    slots.active += 1;
  };
  await acquire();
  try {
    return await task();
  } finally {
    slots.active -= 1;
    const next = slots.waiters.shift();
    if (next) next();
  }
}
var OpenCodeClient = class {
  constructor(baseUrl, token, options = {}) {
    this.baseUrl = baseUrl;
    this.token = token;
    if (!isLoopback(baseUrl)) throw new OpenCodeError("NON_LOOPBACK_UPSTREAM");
    this.inactivityMs = options.inactivityMs ?? INACTIVITY_MS;
    this.maxTransferBytes = options.maxTransferBytes ?? MAX_TRANSFER_BYTES;
  }
  baseUrl;
  token;
  slots = { active: 0, waiters: [] };
  inactivityMs;
  maxTransferBytes;
  /** Hold one of the two global upstream read slots (used by the long-lived SSE stream). */
  async acquireSlot() {
    if (this.slots.active >= 2) {
      await new Promise((resolve) => this.slots.waiters.push(resolve));
    } else {
      this.slots.active += 1;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.slots.active -= 1;
      const next = this.slots.waiters.shift();
      if (next) next();
    };
  }
  get(pathWithQuery, signal) {
    const pathname = new URL(pathWithQuery, this.baseUrl).pathname;
    if (!ALLOWED.some((re) => re.test(pathname))) {
      return Promise.reject(new OpenCodeError("ROUTE_NOT_ALLOWED"));
    }
    return withSemaphore(this.slots, () => this.fetchJson(pathWithQuery, signal));
  }
  async fetchJson(pathWithQuery, externalSignal) {
    const url = new URL(pathWithQuery, this.baseUrl.replace(/\/+$/, "") + "/");
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      throw new OpenCodeError("NON_LOOPBACK_UPSTREAM");
    }
    const controller = new AbortController();
    if (externalSignal) {
      if (externalSignal.aborted) throw new OpenCodeError("ABORTED");
      externalSignal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    let headerIdle = false;
    const headerTimer = setTimeout(() => {
      headerIdle = true;
      controller.abort();
    }, this.inactivityMs);
    let response;
    try {
      response = await fetch(url.href, {
        headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json" },
        redirect: "error",
        signal: controller.signal
      });
    } catch (error) {
      if (externalSignal?.aborted) throw new OpenCodeError(TRANSPORT_ERRORS.ABORT);
      if (headerIdle) throw new OpenCodeError(TRANSPORT_ERRORS.JSON_INACTIVITY);
      const classified = classifyTransportError(error);
      if (classified) throw new OpenCodeError(classified);
      throw error;
    } finally {
      clearTimeout(headerTimer);
    }
    if (response.status === 401 || response.status === 403) throw new OpenCodeError("PERMISSION_REQUIRED", response.status);
    if (response.status === 413) throw new OpenCodeError(TRANSPORT_ERRORS.CAP_413, 413);
    if (response.status === 404) throw new OpenCodeError("NOT_FOUND", 404);
    if (response.status === 429) throw new OpenCodeError("RATE_LIMITED", 429);
    if (response.status >= 500) throw new OpenCodeError("SOURCE_UNAVAILABLE", response.status);
    if (!response.ok) throw new OpenCodeError("REQUEST_FAILED", response.status);
    let bytes = 0;
    let idle;
    let reader;
    const resetIdle = (reject) => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => reject(new OpenCodeError(TRANSPORT_ERRORS.JSON_INACTIVITY)), this.inactivityMs);
    };
    try {
      reader = response.body?.getReader();
      if (!reader) throw new OpenCodeError("EMPTY_RESPONSE");
      const text = await new Promise((resolve, reject) => {
        resetIdle(reject);
        (async () => {
          const decoder = new TextDecoder();
          let result = "";
          for (; ; ) {
            const { value, done } = await reader.read();
            if (done) {
              result += decoder.decode();
              break;
            }
            resetIdle(reject);
            bytes += value.byteLength;
            if (bytes > this.maxTransferBytes) {
              reject(new OpenCodeError(TRANSPORT_ERRORS.TRANSFER_CAP));
              return;
            }
            result += decoder.decode(value, { stream: true });
          }
          resolve(result);
        })().catch((error) => reject(
          error?.name === "AbortError" ? new OpenCodeError(TRANSPORT_ERRORS.ABORT) : new OpenCodeError(classifyTransportError(error) ?? TRANSPORT_ERRORS.NETWORK)
        ));
      });
      try {
        return JSON.parse(text);
      } catch {
        throw new OpenCodeError(TRANSPORT_ERRORS.INVALID_RESPONSE);
      }
    } finally {
      if (idle) clearTimeout(idle);
      if (reader) await reader.cancel().catch(() => {
      });
    }
  }
};

// src/service/migrate.ts
var SCHEMA_VERSION = 7;
function migrate(db) {
  const current = Number(db.prepare("PRAGMA user_version").get().user_version);
  if (current > SCHEMA_VERSION) throw new Error("database schema is newer than this build");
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
  if (current < 7) {
    db.exec("BEGIN");
    try {
      const jobColumns = new Set(db.prepare("PRAGMA table_info(jobs)").all().map((row) => row.name));
      if (!jobColumns.has("trigger")) db.exec("ALTER TABLE jobs ADD COLUMN trigger TEXT NOT NULL DEFAULT 'manual'");
      if (!jobColumns.has("sessions_total")) db.exec("ALTER TABLE jobs ADD COLUMN sessions_total INTEGER NOT NULL DEFAULT 0");
      if (!jobColumns.has("sessions_completed")) db.exec("ALTER TABLE jobs ADD COLUMN sessions_completed INTEGER NOT NULL DEFAULT 0");
      if (!jobColumns.has("started_at")) db.exec("ALTER TABLE jobs ADD COLUMN started_at INTEGER NOT NULL DEFAULT 0");
      if (!jobColumns.has("finished_at")) db.exec("ALTER TABLE jobs ADD COLUMN finished_at INTEGER");
      db.exec("UPDATE jobs SET started_at=updated_at WHERE started_at=0");
      db.exec("UPDATE jobs SET finished_at=updated_at WHERE state IN ('completed','failed')");
      db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_lane ON jobs(source_id, session_id, scope, updated_at DESC, job_id DESC)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(source_id, state, updated_at DESC, job_id DESC)");
      const rows = db.prepare("SELECT job_id, error_class FROM jobs").all();
      const update = db.prepare("UPDATE jobs SET error_class=? WHERE job_id=?");
      for (const row of rows) {
        if (row.error_class) update.run(normalizeErrorClass(row.error_class), row.job_id);
      }
      db.exec("PRAGMA user_version = 7");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

// src/service/store.ts
function hashFields(value) {
  return (0, import_node_crypto2.createHash)("sha256").update(JSON.stringify(value)).digest("hex");
}
var GenerationMismatch = class extends Error {
  constructor() {
    super("source generation changed before commit");
  }
};
var Store = class {
  db;
  cached;
  constructor(dataDir) {
    this.db = new import_node_sqlite.DatabaseSync((0, import_node_path.join)(dataDir, "metrics.sqlite3"));
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;");
    migrate(this.db);
  }
  /** Fixed SQL is prepared once per Store; page-size-dependent SQL is not cached. */
  get preparedStatementCount() {
    return this.cached ? Object.values(this.cached).filter(Boolean).length : 0;
  }
  statements() {
    if (this.cached) return this.cached;
    this.cached = {
      metaGet: this.db.prepare("SELECT value FROM meta WHERE key = ?"),
      metaSet: this.db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"),
      stepHash: this.db.prepare("SELECT field_hash FROM steps WHERE source_id=? AND session_id=? AND message_id=?"),
      stepUpsert: this.db.prepare(`INSERT INTO steps (
        source_id, session_id, message_id, turn_id, created_at, first_token_at, streamed_at, completed_at,
        agent_id, provider_id, model_id, model_variant, input_tokens, output_tokens, reasoning_tokens,
        cache_read_tokens, cache_write_tokens, cost_usd, cost_source, cost_kind, finish, error_type,
        error_status, retry_attempt, retry_at, event_type, event_input_tokens, event_output_tokens,
        event_reasoning_tokens, event_cache_read_tokens, event_cache_write_tokens, event_cost_usd,
        event_status, outcome, persistence, event_at, field_hash
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_id, session_id, message_id) DO UPDATE SET
        turn_id=excluded.turn_id, created_at=excluded.created_at, first_token_at=excluded.first_token_at,
        streamed_at=excluded.streamed_at, completed_at=excluded.completed_at,
        agent_id=excluded.agent_id, provider_id=excluded.provider_id, model_id=excluded.model_id,
        model_variant=excluded.model_variant, input_tokens=excluded.input_tokens,
        output_tokens=excluded.output_tokens, reasoning_tokens=excluded.reasoning_tokens,
        cache_read_tokens=excluded.cache_read_tokens, cache_write_tokens=excluded.cache_write_tokens,
        cost_usd=excluded.cost_usd, cost_source=excluded.cost_source, cost_kind=excluded.cost_kind,
        finish=excluded.finish, error_type=excluded.error_type, error_status=excluded.error_status,
        retry_attempt=excluded.retry_attempt, retry_at=excluded.retry_at,
        event_type=excluded.event_type, event_input_tokens=excluded.event_input_tokens,
        event_output_tokens=excluded.event_output_tokens, event_reasoning_tokens=excluded.event_reasoning_tokens,
        event_cache_read_tokens=excluded.event_cache_read_tokens, event_cache_write_tokens=excluded.event_cache_write_tokens,
        event_cost_usd=excluded.event_cost_usd, event_status=excluded.event_status, outcome=excluded.outcome,
        persistence=excluded.persistence, event_at=excluded.event_at, field_hash=excluded.field_hash`),
      toolUpsert: this.db.prepare(`INSERT INTO tools (
        source_id, session_id, message_id, tool_id, name, created_at, ran_at, completed_at,
        status, executed, error_type, error_status, field_hash
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_id, session_id, message_id, tool_id) DO UPDATE SET
        name=excluded.name, created_at=excluded.created_at, ran_at=excluded.ran_at,
        completed_at=excluded.completed_at, status=excluded.status, executed=excluded.executed,
        error_type=excluded.error_type, error_status=excluded.error_status, field_hash=excluded.field_hash
      WHERE tools.field_hash <> excluded.field_hash`),
      sessionGet: this.db.prepare("SELECT * FROM sessions WHERE source_id=? AND session_id=?"),
      sessionUpsert: this.db.prepare(`INSERT INTO sessions (
        source_id, session_id, parent_id, project_id, created_at, activity_at, archived, deleted,
        history_state, indexed_count, oldest_indexed_at, newest_indexed_at, live_capture_start,
        cum_cost_usd, cum_cost_source, cum_cost_kind, cum_input, cum_output, cum_reasoning,
        cum_cache_read, cum_cache_write, cum_observed_at, metadata_observed_at, field_hash
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_id, session_id) DO UPDATE SET
        parent_id=excluded.parent_id, project_id=excluded.project_id,
        activity_at=excluded.activity_at, archived=excluded.archived, deleted=excluded.deleted,
        history_state=excluded.history_state, indexed_count=excluded.indexed_count,
        oldest_indexed_at=excluded.oldest_indexed_at, newest_indexed_at=excluded.newest_indexed_at,
        live_capture_start=excluded.live_capture_start,
        cum_cost_usd=excluded.cum_cost_usd, cum_cost_source=excluded.cum_cost_source,
        cum_cost_kind=excluded.cum_cost_kind, cum_input=excluded.cum_input,
        cum_output=excluded.cum_output, cum_reasoning=excluded.cum_reasoning,
        cum_cache_read=excluded.cum_cache_read, cum_cache_write=excluded.cum_cache_write,
        cum_observed_at=excluded.cum_observed_at, metadata_observed_at=excluded.metadata_observed_at,
        field_hash=excluded.field_hash`),
      stepsAll: this.db.prepare("SELECT * FROM steps WHERE session_id=? AND source_id=? ORDER BY created_at DESC"),
      stepsLimited: this.db.prepare("SELECT * FROM steps WHERE session_id=? AND source_id=? ORDER BY created_at DESC LIMIT ?"),
      toolsForSession: this.db.prepare("SELECT * FROM tools WHERE session_id=? AND source_id=?"),
      boundariesForSession: this.db.prepare("SELECT * FROM user_boundaries WHERE session_id=? AND source_id=? ORDER BY created_at"),
      compactionsForSession: this.db.prepare("SELECT * FROM compaction_usage WHERE session_id=? AND source_id=?"),
      retriesForSession: this.db.prepare("SELECT * FROM retry_events WHERE session_id=? AND source_id=?"),
      executionsForSession: this.db.prepare("SELECT * FROM execution_events WHERE session_id=? AND source_id=?"),
      chainGet: this.db.prepare("SELECT * FROM sync_state WHERE source_id=? AND session_id=? AND chain_id=?"),
      recentSessions: this.db.prepare("SELECT * FROM sessions WHERE source_id=? AND deleted=0 AND archived=0 ORDER BY activity_at DESC, session_id DESC LIMIT ?"),
      recentSessionsWithArchived: this.db.prepare("SELECT * FROM sessions WHERE source_id=? AND deleted=0 ORDER BY activity_at DESC, session_id DESC LIMIT ?"),
      knownSessionIds: this.db.prepare("SELECT session_id FROM sessions WHERE source_id=?"),
      sessionExists: this.db.prepare("SELECT 1 FROM sessions WHERE source_id=? AND session_id=?"),
      sessionActivity: this.db.prepare("SELECT activity_at FROM sessions WHERE source_id=? AND session_id=?"),
      sessionByParent: this.db.prepare("SELECT session_id FROM sessions WHERE source_id=? AND parent_id=?"),
      partialStep: this.db.prepare("SELECT persistence FROM steps WHERE source_id=? AND session_id=? AND message_id=?")
    };
    return this.cached;
  }
  getMeta(key) {
    const row = this.statements().metaGet.get(key);
    return row ? row.value : null;
  }
  setMeta(key, value) {
    this.statements().metaSet.run(key, value);
  }
  /** Persisted identity nonce: each LiveCapture instance gets a unique value. */
  allocateLocalNonce() {
    const next = Number(this.getMeta("local_nonce") ?? "0") + 1;
    this.setMeta("local_nonce", String(next));
    return next;
  }
  bumpAggregate(scopeKey) {
    const key = `aggregate:${scopeKey}`;
    const next = Number(this.getMeta(key) ?? "0") + 1;
    this.setMeta(key, String(next));
    return next;
  }
  aggregateVersion(scopeKey) {
    return Number(this.getMeta(`aggregate:${scopeKey}`) ?? "0");
  }
  hasStep(sourceId, sessionId, messageId) {
    return !!this.statements().stepHash.get(sourceId, sessionId, messageId);
  }
  /** A partial row may be upgraded by a later authoritative read; it is not complete. */
  isPartialStep(sourceId, sessionId, messageId) {
    const row = this.statements().partialStep.get(sourceId, sessionId, messageId);
    return !!row && row.persistence === "partial";
  }
  upsertSession(sourceId, snapshot, generation, expectedGeneration) {
    if (expectedGeneration !== void 0 && expectedGeneration !== generation) throw new GenerationMismatch();
    const incomingHash = hashFields([
      snapshot.parentId,
      snapshot.projectId,
      snapshot.historyState,
      snapshot.indexedCount,
      snapshot.oldestIndexedAt,
      snapshot.newestIndexedAt,
      snapshot.observedAt,
      snapshot.costUsd,
      snapshot.input,
      snapshot.output,
      snapshot.reasoning,
      snapshot.cacheRead,
      snapshot.cacheWrite
    ]);
    const prior = this.statements().sessionGet.get(sourceId, snapshot.sessionId);
    const before = prior ? hashFields([prior.field_hash, prior.archived, prior.deleted, prior.metadata_observed_at]) : "";
    const after = hashFields([incomingHash, snapshot.archived, snapshot.deleted, snapshot.metadataObservedAt ?? null]);
    if (prior && before === after) return;
    const priorActivity = prior?.activity_at != null ? Number(prior.activity_at) : null;
    const incomingActivity = snapshot.activityAt;
    const activityAt = priorActivity === null ? incomingActivity : incomingActivity === null ? priorActivity : Math.max(priorActivity, incomingActivity);
    const deleted = prior ? Number(prior.deleted ?? 0) || snapshot.deleted : snapshot.deleted;
    const indexedCount = prior ? Math.max(Number(prior.indexed_count ?? 0), snapshot.indexedCount) : snapshot.indexedCount;
    const oldest = prior && prior.oldest_indexed_at != null ? Math.min(Number(prior.oldest_indexed_at), snapshot.oldestIndexedAt ?? Number(prior.oldest_indexed_at)) : snapshot.oldestIndexedAt;
    const newest = prior && prior.newest_indexed_at != null ? Math.max(Number(prior.newest_indexed_at), snapshot.newestIndexedAt ?? Number(prior.newest_indexed_at)) : snapshot.newestIndexedAt;
    const priorObserved = prior?.cum_observed_at != null ? Number(prior.cum_observed_at) : null;
    const incomingObserved = snapshot.observedAt;
    const useCumulative = !prior || incomingObserved !== null && (priorObserved === null || incomingObserved >= priorObserved);
    const priorMetaAt = prior?.metadata_observed_at != null ? Number(prior.metadata_observed_at) : null;
    const incomingMetaAt = snapshot.metadataObservedAt ?? null;
    const useMetadata = !prior || incomingMetaAt !== null && (priorMetaAt === null || incomingMetaAt > priorMetaAt);
    const liveStart = prior && prior.live_capture_start != null ? Number(prior.live_capture_start) : snapshot.liveCaptureStart ?? null;
    const boundParentId = prior ? useMetadata ? snapshot.parentId ?? null : prior.parent_id ?? null : snapshot.parentId ?? null;
    const boundProjectId = prior ? useMetadata ? snapshot.projectId ?? null : prior.project_id ?? null : snapshot.projectId ?? null;
    this.statements().sessionUpsert.run(
      sourceId,
      snapshot.sessionId,
      boundParentId,
      boundProjectId,
      snapshot.createdAt ?? prior?.created_at ?? null,
      activityAt,
      useMetadata ? snapshot.archived : prior?.archived ?? snapshot.archived,
      deleted,
      snapshot.historyState,
      indexedCount,
      oldest,
      newest,
      liveStart,
      useCumulative ? snapshot.costUsd : prior?.cum_cost_usd ?? null,
      useCumulative ? "session_cumulative" : prior?.cum_cost_source ?? null,
      useCumulative ? "reported_or_estimated" : prior?.cum_cost_kind ?? null,
      useCumulative ? snapshot.input : prior?.cum_input ?? null,
      useCumulative ? snapshot.output : prior?.cum_output ?? null,
      useCumulative ? snapshot.reasoning : prior?.cum_reasoning ?? null,
      useCumulative ? snapshot.cacheRead : prior?.cum_cache_read ?? null,
      useCumulative ? snapshot.cacheWrite : prior?.cum_cache_write ?? null,
      useCumulative ? incomingObserved : priorObserved,
      useMetadata ? incomingMetaAt : priorMetaAt,
      after
    );
  }
  writeStepAndTools(sourceId, step, tools) {
    const stmts = this.statements();
    const prior = stmts.stepHash.get(sourceId, step.sessionId, step.messageId);
    if (!prior || prior.field_hash !== step.fieldHash) {
      stmts.stepUpsert.run(
        sourceId,
        step.sessionId,
        step.messageId,
        step.turnId,
        step.timing.created,
        step.timing.firstToken,
        step.timing.streamed,
        step.timing.completed,
        step.agent,
        step.providerId,
        step.modelId,
        step.modelVariant,
        step.tokens.input,
        step.tokens.output,
        step.tokens.reasoning,
        step.tokens.cacheRead,
        step.tokens.cacheWrite,
        step.costUsd,
        step.costSource,
        step.costKind,
        step.finish,
        step.errorType,
        step.errorStatus,
        step.retryAttempt ?? null,
        step.retryAt ?? null,
        step.eventType ?? null,
        step.eventTokens?.input ?? null,
        step.eventTokens?.output ?? null,
        step.eventTokens?.reasoning ?? null,
        step.eventTokens?.cacheRead ?? null,
        step.eventTokens?.cacheWrite ?? null,
        step.eventCostUsd ?? null,
        step.eventStatus ?? null,
        step.outcome ?? null,
        step.persistence ?? "authoritative",
        step.eventAt ?? null,
        step.fieldHash
      );
    }
    if (tools.length === 0) return;
    for (const tool of tools) {
      stmts.toolUpsert.run(
        sourceId,
        step.sessionId,
        step.messageId,
        tool.toolId,
        tool.name,
        tool.createdAt,
        tool.ranAt,
        tool.completedAt,
        tool.status,
        tool.executed,
        tool.errorType,
        tool.errorStatus,
        hashFields(tool)
      );
    }
  }
  upsertStep(sourceId, step, tools, generation) {
    const before = this.statements().stepHash.get(sourceId, step.sessionId, step.messageId);
    if (before && before.field_hash === step.fieldHash) return false;
    this.db.exec("BEGIN");
    try {
      this.writeStepAndTools(sourceId, step, tools);
      this.setMeta("source_generation", String(generation));
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /** One generation-checked transaction for step, tools, session metadata and aggregate invalidation. */
  commitFinalStep(sourceId, step, tools, sessionUpdate, generation, currentGeneration) {
    if (currentGeneration() !== generation) return false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (currentGeneration() !== generation) {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.writeStepAndTools(sourceId, step, tools);
      if (sessionUpdate) this.upsertSession(sourceId, sessionUpdate, generation, generation);
      this.bumpAggregate(step.sessionId);
      this.bumpAggregate("global");
      this.setMeta("source_generation", String(generation));
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  stepRows(sessionId, limit) {
    const stmts = this.statements();
    const rows = limit === void 0 ? stmts.stepsAll.all(sessionId, this.defaultSourceId()) : stmts.stepsLimited.all(sessionId, this.defaultSourceId(), limit);
    return rows.map((r) => ({
      messageId: r.message_id,
      sessionId: r.session_id,
      turnId: r.turn_id ?? null,
      agent: r.agent_id ?? null,
      providerId: r.provider_id ?? null,
      modelId: r.model_id ?? null,
      modelVariant: r.model_variant ?? null,
      timing: {
        created: r.created_at ?? null,
        firstToken: r.first_token_at ?? null,
        streamed: r.streamed_at ?? null,
        completed: r.completed_at ?? null
      },
      tokens: {
        input: r.input_tokens ?? null,
        output: r.output_tokens ?? null,
        reasoning: r.reasoning_tokens ?? null,
        cacheRead: r.cache_read_tokens ?? null,
        cacheWrite: r.cache_write_tokens ?? null
      },
      costUsd: r.cost_usd ?? null,
      costSource: r.cost_source ?? null,
      costKind: r.cost_kind ?? null,
      finish: r.finish ?? null,
      errorType: r.error_type ?? null,
      errorStatus: r.error_status ?? null,
      retryAttempt: r.retry_attempt ?? null,
      retryAt: r.retry_at ?? null,
      eventType: r.event_type ?? null,
      // Ordinary steps have no event tokens: do not allocate an all-null object.
      // Direct null checks avoid the temporary array; explicit zero still counts.
      ...r.event_input_tokens !== null || r.event_output_tokens !== null || r.event_reasoning_tokens !== null || r.event_cache_read_tokens !== null || r.event_cache_write_tokens !== null ? {
        eventTokens: {
          input: r.event_input_tokens ?? null,
          output: r.event_output_tokens ?? null,
          reasoning: r.event_reasoning_tokens ?? null,
          cacheRead: r.event_cache_read_tokens ?? null,
          cacheWrite: r.event_cache_write_tokens ?? null
        }
      } : {},
      eventCostUsd: r.event_cost_usd ?? null,
      eventStatus: r.event_status ?? null,
      outcome: r.outcome ?? void 0,
      persistence: r.persistence ?? "authoritative",
      eventAt: r.event_at ?? null,
      fieldHash: r.field_hash
    }));
  }
  steps(sessionId, limit) {
    return this.stepRows(sessionId, limit);
  }
  allSteps(sessionId) {
    return this.stepRows(sessionId);
  }
  sessionSnapshot(sessionId) {
    const r = this.statements().sessionGet.get(this.defaultSourceId(), sessionId);
    if (!r) return null;
    return {
      sessionId: r.session_id,
      parentId: r.parent_id ?? null,
      projectId: r.project_id ?? null,
      createdAt: r.created_at ?? null,
      activityAt: r.activity_at ?? null,
      archived: Number(r.archived),
      deleted: Number(r.deleted),
      historyState: r.history_state,
      indexedCount: Number(r.indexed_count),
      oldestIndexedAt: r.oldest_indexed_at ?? null,
      newestIndexedAt: r.newest_indexed_at ?? null,
      costUsd: r.cum_cost_usd ?? null,
      input: r.cum_input ?? null,
      output: r.cum_output ?? null,
      reasoning: r.cum_reasoning ?? null,
      cacheRead: r.cum_cache_read ?? null,
      cacheWrite: r.cum_cache_write ?? null,
      observedAt: r.cum_observed_at ?? null,
      metadataObservedAt: r.metadata_observed_at ?? null,
      liveCaptureStart: r.live_capture_start ?? null
    };
  }
  defaultSourceId() {
    return this.getMeta("source_id") ?? "default";
  }
  /** Discovery membership upsert + global cursor invalidation in one transaction. */
  commitDiscoveryMembership(sourceId, snapshot, generation, expectedGeneration, membershipChanged, currentGeneration) {
    if (currentGeneration() !== expectedGeneration) return false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (currentGeneration() !== expectedGeneration) {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.upsertSession(sourceId, snapshot, generation, expectedGeneration);
      if (membershipChanged) this.bumpAggregate("global");
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /** Batch commit for a backfill page, guarded by the source generation. */
  commitBackfillPage(sourceId, rows, sessionId, generation, currentGeneration, activityTimes = [], extras = {}) {
    if (currentGeneration() !== generation) return false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (currentGeneration() !== generation) {
        this.db.exec("ROLLBACK");
        return false;
      }
      const distinctIds = [...new Set(rows.map((row) => row.step.messageId))];
      const knownBefore = /* @__PURE__ */ new Set();
      if (distinctIds.length > 0) {
        const placeholders = distinctIds.map(() => "?").join(",");
        const found = this.db.prepare(
          `SELECT message_id FROM steps WHERE source_id=? AND session_id=? AND message_id IN (${placeholders})`
        ).all(sourceId, sessionId, ...distinctIds);
        for (const row of found) knownBefore.add(row.message_id);
      }
      const distinctFresh = distinctIds.filter((id) => !knownBefore.has(id)).length;
      for (const row of rows) this.writeStepAndTools(sourceId, row.step, row.tools);
      const stmts = this.statements();
      const users = extras.users ?? [];
      if (users.length > 0) {
        stmts.userInsert ??= this.db.prepare("INSERT OR IGNORE INTO user_boundaries(source_id,session_id,user_message_id,created_at) VALUES(?,?,?,?)");
        for (const user of users) stmts.userInsert.run(sourceId, sessionId, user.id, user.createdAt ?? null);
      }
      const compactions = extras.compactions ?? [];
      if (compactions.length > 0) {
        stmts.compactionUpsert ??= this.db.prepare(`INSERT INTO compaction_usage(
          source_id,session_id,message_id,observed_at,input_tokens,output_tokens,reasoning_tokens,
          cache_read_tokens,cache_write_tokens,cost_usd,cost_kind,field_hash
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(source_id,session_id,message_id) DO UPDATE SET
          observed_at=excluded.observed_at, input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
          reasoning_tokens=excluded.reasoning_tokens, cache_read_tokens=excluded.cache_read_tokens,
          cache_write_tokens=excluded.cache_write_tokens, cost_usd=excluded.cost_usd,
          cost_kind=excluded.cost_kind, field_hash=excluded.field_hash
        WHERE compaction_usage.field_hash <> excluded.field_hash`);
        for (const compaction of compactions) {
          stmts.compactionUpsert.run(
            sourceId,
            sessionId,
            compaction.messageId,
            compaction.observedAt,
            compaction.tokens.input,
            compaction.tokens.output,
            compaction.tokens.reasoning,
            compaction.tokens.cacheRead,
            compaction.tokens.cacheWrite,
            compaction.cost,
            compaction.cost !== null ? "reported_or_estimated" : null,
            hashFields([compaction.tokens, compaction.cost, compaction.observedAt])
          );
        }
      }
      const retries = extras.retries ?? [];
      if (retries.length > 0) {
        stmts.retryInsert ??= this.db.prepare(`INSERT OR IGNORE INTO retry_events(
          source_id,record_id,event_id,dedupe_key,session_id,message_id,attempt,scheduled_at,error_type,error_status
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`);
        for (const retry of retries) {
          stmts.retryInsert.run(
            sourceId,
            retry.recordId,
            retry.eventId,
            `${sessionId}:${retry.messageId ?? ""}:${retry.attempt ?? ""}:${retry.scheduledAt ?? ""}`,
            sessionId,
            retry.messageId,
            retry.attempt,
            retry.scheduledAt,
            retry.errorType,
            retry.errorStatus
          );
        }
      }
      if (rows.length > 0 || activityTimes.length > 0) {
        const prior = this.sessionSnapshot(sessionId);
        const activityAt = [...rows.map((r) => r.step.timing.completed ?? r.step.timing.created), ...activityTimes].filter((v) => v !== null);
        const newest = activityAt.length ? Math.max(...activityAt) : null;
        const oldest = activityAt.length ? Math.min(...activityAt) : null;
        this.upsertSession(sourceId, {
          sessionId,
          parentId: prior?.parentId ?? null,
          projectId: prior?.projectId ?? null,
          createdAt: prior?.createdAt ?? null,
          activityAt: newest ?? prior?.activityAt ?? null,
          archived: prior?.archived ?? 0,
          deleted: prior?.deleted ?? 0,
          historyState: prior?.historyState ?? "recent",
          indexedCount: (prior?.indexedCount ?? 0) + distinctFresh,
          oldestIndexedAt: prior?.oldestIndexedAt != null && oldest != null ? Math.min(prior.oldestIndexedAt, oldest) : prior?.oldestIndexedAt ?? oldest,
          newestIndexedAt: newest ?? prior?.newestIndexedAt ?? null,
          costUsd: prior?.costUsd ?? null,
          input: prior?.input ?? null,
          output: prior?.output ?? null,
          reasoning: prior?.reasoning ?? null,
          cacheRead: prior?.cacheRead ?? null,
          cacheWrite: prior?.cacheWrite ?? null,
          observedAt: prior?.observedAt ?? null,
          metadataObservedAt: prior?.metadataObservedAt ?? null,
          liveCaptureStart: prior?.liveCaptureStart ?? null
        }, generation, generation);
      }
      this.bumpAggregate(sessionId);
      this.bumpAggregate("global");
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /** Root deletion tombstones every locally known descendant while retaining its metrics. */
  tombstoneTree(sourceId, rootId, generation, currentGeneration) {
    if (currentGeneration() !== generation) return null;
    const ids = [];
    const seen = /* @__PURE__ */ new Set();
    const queue = [rootId];
    while (queue.length > 0) {
      const id = queue.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      const children = this.statements().sessionByParent.all(sourceId, id);
      for (const child of children) queue.push(child.session_id);
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (currentGeneration() !== generation) {
        this.db.exec("ROLLBACK");
        return null;
      }
      for (const id of ids) {
        const existing = this.statements().sessionExists.get(sourceId, id);
        if (existing) this.db.prepare("UPDATE sessions SET deleted=1 WHERE source_id=? AND session_id=?").run(sourceId, id);
        else this.db.prepare("INSERT INTO sessions(source_id,session_id,deleted,history_state,indexed_count,field_hash) VALUES(?,?,1,?,0,?)").run(sourceId, id, "tombstoned", "tombstone");
        this.bumpAggregate(id);
      }
      this.bumpAggregate("global");
      this.db.exec("COMMIT");
      return ids;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  setSessionHistoryState(sourceId, sessionId, complete) {
    const snapshot = this.sessionSnapshot(sessionId);
    if (!snapshot) return;
    this.db.prepare("UPDATE sessions SET history_state=? WHERE source_id=? AND session_id=?").run(complete ? "complete" : "partial", sourceId, sessionId);
  }
  /** Execution-lifecycle activity: null-aware max, generation-checked. */
  touchActivity(sourceId, sessionId, at, generation, currentGeneration) {
    if (at === null || currentGeneration() !== generation) return false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (currentGeneration() !== generation) {
        this.db.exec("ROLLBACK");
        return false;
      }
      const row = this.statements().sessionActivity.get(sourceId, sessionId);
      if (!row) {
        this.db.exec("ROLLBACK");
        return false;
      }
      const prior = row.activity_at != null ? Number(row.activity_at) : null;
      const next = prior === null ? at : Math.max(prior, at);
      this.db.prepare("UPDATE sessions SET activity_at=? WHERE source_id=? AND session_id=?").run(next, sourceId, sessionId);
      this.bumpAggregate(sessionId);
      this.bumpAggregate("global");
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  knownSessionIds() {
    const rows = this.statements().knownSessionIds.all(this.defaultSourceId());
    return rows.map((row) => row.session_id);
  }
  recentSessions(limit, includeArchived) {
    const stmts = this.statements();
    const rows = (includeArchived ? stmts.recentSessionsWithArchived : stmts.recentSessions).all(this.defaultSourceId(), limit);
    return rows.map((r) => ({
      sessionId: r.session_id,
      parentId: r.parent_id ?? null,
      projectId: r.project_id ?? null,
      createdAt: r.created_at ?? null,
      activityAt: r.activity_at ?? null,
      archived: Number(r.archived),
      deleted: Number(r.deleted),
      historyState: r.history_state,
      indexedCount: Number(r.indexed_count),
      oldestIndexedAt: r.oldest_indexed_at ?? null,
      newestIndexedAt: r.newest_indexed_at ?? null,
      costUsd: r.cum_cost_usd ?? null,
      input: r.cum_input ?? null,
      output: r.cum_output ?? null,
      reasoning: r.cum_reasoning ?? null,
      cacheRead: r.cum_cache_read ?? null,
      cacheWrite: r.cum_cache_write ?? null,
      observedAt: r.cum_observed_at ?? null,
      metadataObservedAt: r.metadata_observed_at ?? null,
      liveCaptureStart: r.live_capture_start ?? null
    }));
  }
  allSessions(includeArchived) {
    return this.recentSessions(1e4, includeArchived);
  }
  stepsPage(sessionId, beforeId, limit) {
    const all = this.allSteps(sessionId);
    let start2 = 0;
    if (beforeId) {
      const index = all.findIndex((step) => step.messageId === beforeId);
      if (index >= 0) start2 = index + 1;
    }
    const items = all.slice(start2, start2 + limit);
    const remaining = Math.max(0, all.length - start2 - items.length);
    return { items, nextCursor: items.length === limit && start2 + limit < all.length ? items[items.length - 1].messageId : null, overflowCount: remaining };
  }
  getSettings(fallback) {
    const raw = this.getMeta("settings");
    if (!raw) return fallback;
    try {
      return { ...fallback, ...JSON.parse(raw) };
    } catch {
      return fallback;
    }
  }
  setSettings(value) {
    this.setMeta("settings", JSON.stringify(value));
  }
  normalizeJobRow(row) {
    if (!row) return null;
    return { ...row, error_class: normalizeErrorClass(row.error_class) };
  }
  saveJob(job) {
    this.db.prepare(`INSERT INTO jobs(job_id,source_id,session_id,scope,mode,trigger,state,current_session,pages_committed,
      sessions_total,sessions_completed,error_class,started_at,finished_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET
      state=excluded.state, current_session=excluded.current_session, pages_committed=excluded.pages_committed,
      sessions_total=excluded.sessions_total, sessions_completed=excluded.sessions_completed,
      error_class=excluded.error_class, started_at=excluded.started_at, finished_at=excluded.finished_at,
      updated_at=excluded.updated_at`).run(
      job.jobId,
      this.defaultSourceId(),
      job.sessionId,
      job.scope,
      job.mode,
      job.trigger ?? "manual",
      job.state,
      job.currentSession,
      job.pagesCommitted,
      job.sessionsTotal ?? 0,
      job.sessionsCompleted ?? 0,
      normalizeErrorClass(job.errorClass),
      job.startedAt ?? 0,
      job.finishedAt ?? null,
      job.updatedAt
    );
  }
  getJob(jobId, sourceId = this.defaultSourceId()) {
    return this.normalizeJobRow(this.db.prepare("SELECT * FROM jobs WHERE job_id=? AND source_id=?").get(jobId, sourceId) ?? null);
  }
  /** Bounded projection: SQL returns at most 10 rows plus a separate total. */
  listJobs(sourceId = this.defaultSourceId(), limit = 10) {
    const rows = this.db.prepare(`SELECT * FROM jobs WHERE source_id=?
      ORDER BY CASE WHEN state IN ('queued','running','paused') THEN 0 ELSE 1 END,
      updated_at DESC, job_id DESC LIMIT ?`).all(sourceId, limit);
    const totalRow = this.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE source_id=?").get(sourceId);
    return { items: rows.map((row) => this.normalizeJobRow(row)), total: Number(totalRow.n) };
  }
  /** Bounded latest-job lookup for a session/scope. */
  getJobsForSession(sessionId, scope, sourceId = this.defaultSourceId(), limit = 10) {
    const rows = this.db.prepare(`SELECT * FROM jobs WHERE source_id=? AND session_id=? AND scope=?
      ORDER BY updated_at DESC, job_id DESC LIMIT ?`).all(sourceId, sessionId, scope, limit);
    return rows.map((row) => this.normalizeJobRow(row));
  }
  getCurrentHostSession(sourceId = this.defaultSourceId()) {
    return this.getMeta(`source_current_host_session:${sourceId}`);
  }
  setCurrentHostSession(sessionId, sourceId = this.defaultSourceId()) {
    const prior = this.getCurrentHostSession(sourceId);
    if (prior === sessionId) return false;
    this.setMeta(`source_current_host_session:${sourceId}`, sessionId);
    return true;
  }
  findJob(sessionId, scope, mode, sourceId = this.defaultSourceId()) {
    return this.normalizeJobRow(this.db.prepare("SELECT * FROM jobs WHERE session_id=? AND scope=? AND mode=? AND source_id=? ORDER BY updated_at DESC, job_id DESC LIMIT 1").get(sessionId, scope, mode, sourceId) ?? null);
  }
  /** Active job for a session/scope, independent of recent/full mode. */
  findActiveJob(sessionId, scope, sourceId = this.defaultSourceId()) {
    return this.normalizeJobRow(this.db.prepare("SELECT * FROM jobs WHERE session_id=? AND scope=? AND source_id=? AND state IN ('queued','running','paused') ORDER BY updated_at DESC, job_id DESC LIMIT 1").get(sessionId, scope, sourceId) ?? null);
  }
  activeJobs(sourceId = this.defaultSourceId()) {
    return this.db.prepare("SELECT * FROM jobs WHERE source_id=? AND state IN ('queued','running') ORDER BY updated_at DESC, job_id DESC").all(sourceId).map((row) => this.normalizeJobRow(row));
  }
  /**
   * Atomically move to a new source namespace. Old rows/jobs/chains stay in the
   * old namespace; only the meta pointers and global revision move.
   */
  rotateSource(oldId, newId, anchors, projects, generation) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO sources(source_id,fingerprint,anchors_json,project_ids_json,generation,first_seen_at,last_seen_at) VALUES(?,?,?,?,?,?,?)").run(newId, "rotated", JSON.stringify(anchors), JSON.stringify(projects), generation, Date.now(), Date.now());
      this.db.prepare("UPDATE sources SET last_seen_at=? WHERE source_id=?").run(Date.now(), oldId);
      this.db.prepare("UPDATE jobs SET state='paused', error_class='SOURCE_ROTATED', updated_at=? WHERE source_id=? AND state IN ('queued','running')").run(Date.now(), oldId);
      this.setMeta("source_id", newId);
      this.setMeta("source_anchors", JSON.stringify(anchors));
      this.setMeta("source_projects", JSON.stringify(projects));
      this.setMeta("source_generation", String(generation));
      this.bumpAggregate("global");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  saveChain(chain) {
    this.db.prepare(`INSERT INTO sync_state(source_id,session_id,chain_id,cursor,filters_json,complete,updated_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_id,session_id,chain_id) DO UPDATE SET
      cursor=excluded.cursor, filters_json=excluded.filters_json, complete=excluded.complete, updated_at=excluded.updated_at`).run(this.defaultSourceId(), chain.sessionId, chain.chainId, chain.cursor, chain.filtersJson, chain.complete ? 1 : 0, chain.updatedAt);
  }
  getChain(sessionId, chainId) {
    const row = this.statements().chainGet.get(this.defaultSourceId(), sessionId, chainId);
    if (!row) return null;
    return { ...row, filtersJson: row.filters_json ?? "" };
  }
  deleteChains(sessionId) {
    this.db.prepare("DELETE FROM sync_state WHERE source_id=? AND session_id=?").run(this.defaultSourceId(), sessionId);
  }
  /** Invalidate one directional chain only, inside the caller's transaction. */
  deleteChain(sessionId, chainId) {
    this.db.prepare("DELETE FROM sync_state WHERE source_id=? AND session_id=? AND chain_id=?").run(this.defaultSourceId(), sessionId, chainId);
  }
  clearAllMetrics() {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of ["steps", "tools", "turns", "user_boundaries", "sessions", "sync_state", "jobs", "retry_events", "execution_events", "compaction_usage"]) {
        this.db.exec(`DELETE FROM ${table}`);
      }
      this.db.exec("DELETE FROM meta WHERE key NOT LIKE 'source_%'");
      this.db.exec("COMMIT");
      this.checkpoint();
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  allTools(sessionId) {
    const rows = this.statements().toolsForSession.all(sessionId, this.defaultSourceId());
    return rows.map((r) => ({
      messageId: r.message_id,
      toolId: r.tool_id,
      name: r.name ?? null,
      createdAt: r.created_at ?? null,
      ranAt: r.ran_at ?? null,
      completedAt: r.completed_at ?? null,
      status: r.status ?? null,
      executed: Number(r.executed),
      errorType: r.error_type ?? null,
      errorStatus: r.error_status ?? null
    }));
  }
  userBoundaries(sessionId) {
    const rows = this.statements().boundariesForSession.all(sessionId, this.defaultSourceId());
    return rows.map((r) => ({ userMessageId: r.user_message_id, createdAt: Number(r.created_at) }));
  }
  compactionUsage(sessionId) {
    const rows = this.statements().compactionsForSession.all(sessionId, this.defaultSourceId());
    return rows.map((r) => ({
      messageId: r.message_id,
      observedAt: r.observed_at ?? null,
      tokens: {
        input: r.input_tokens ?? null,
        output: r.output_tokens ?? null,
        reasoning: r.reasoning_tokens ?? null,
        cacheRead: r.cache_read_tokens ?? null,
        cacheWrite: r.cache_write_tokens ?? null
      },
      costUsd: r.cost_usd ?? null
    }));
  }
  retries(sessionId) {
    const rows = this.statements().retriesForSession.all(sessionId, this.defaultSourceId());
    return rows.map((r) => ({
      recordId: r.record_id,
      eventId: r.event_id ?? null,
      sessionId,
      messageId: r.message_id ?? null,
      attempt: r.attempt ?? null,
      scheduledAt: r.scheduled_at ?? null,
      errorType: r.error_type ?? null,
      errorStatus: r.error_status ?? null
    }));
  }
  executionEvents(sessionId) {
    const rows = this.statements().executionsForSession.all(sessionId, this.defaultSourceId());
    return rows.map((r) => ({
      recordId: r.record_id,
      eventId: r.event_id ?? null,
      sessionId,
      kind: r.kind,
      at: r.at ?? null,
      errorType: r.error_type ?? null,
      errorStatus: r.error_status ?? null
    }));
  }
  addLiveEvent(sourceId, sessionId, recordId, eventId, kind, at, errorType, errorStatus, generation, currentGeneration, messageId = null, attempt = null) {
    if (currentGeneration() !== generation) return false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (currentGeneration() !== generation) {
        this.db.exec("ROLLBACK");
        return false;
      }
      if (kind === "session.retry.scheduled") {
        const dedupeKey = messageId ? `${sessionId}:${messageId}:${attempt ?? ""}:${at ?? ""}` : eventId ?? recordId;
        this.db.prepare(`INSERT OR IGNORE INTO retry_events(
          source_id,record_id,event_id,dedupe_key,session_id,message_id,attempt,scheduled_at,error_type,error_status
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(sourceId, recordId, eventId, dedupeKey, sessionId, messageId, attempt, at, errorType, errorStatus);
      } else {
        this.db.prepare(`INSERT OR IGNORE INTO execution_events(source_id,record_id,event_id,session_id,kind,at,error_type,error_status)
          VALUES(?,?,?,?,?,?,?,?)`).run(sourceId, recordId, eventId, sessionId, kind, at, errorType, errorStatus);
      }
      this.bumpAggregate(sessionId);
      this.bumpAggregate("global");
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /** Retention uses persisted real activity, never Session.Info.time.updated. */
  applyRetention(retentionDays) {
    if (retentionDays === "forever" || !Number.isFinite(retentionDays)) return 0;
    const cutoff = Date.now() - Math.floor(retentionDays) * 864e5;
    const sourceId = this.defaultSourceId();
    const rows = this.db.prepare("SELECT session_id FROM sessions WHERE source_id=? AND activity_at IS NOT NULL AND activity_at < ?").all(sourceId, cutoff);
    if (rows.length === 0) return 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { session_id } of rows) {
        for (const table of ["steps", "tools", "turns", "user_boundaries", "compaction_usage", "retry_events", "execution_events", "sync_state", "jobs"]) {
          this.db.prepare(`DELETE FROM ${table} WHERE source_id=? AND session_id=?`).run(sourceId, session_id);
        }
        this.db.prepare("DELETE FROM sessions WHERE source_id=? AND session_id=?").run(sourceId, session_id);
      }
      for (const { session_id } of rows) this.bumpAggregate(session_id);
      this.bumpAggregate("global");
      this.db.exec("COMMIT");
      this.checkpoint();
      return rows.length;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  checkpoint() {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  close() {
    this.checkpoint();
    this.db.close();
  }
};

// src/service/source.ts
var import_node_crypto3 = require("node:crypto");
var SourceState = class {
  constructor(store) {
    this.store = store;
    this.id = store.getMeta("source_id") ?? (0, import_node_crypto3.randomUUID)();
    store.setMeta("source_id", this.id);
    this.generation = Number(store.getMeta("source_generation") ?? "0") + 1;
    store.setMeta("source_generation", String(this.generation));
    store.bumpAggregate("global");
    this.anchors = JSON.parse(store.getMeta("source_anchors") ?? "[]");
    this.projectIds = JSON.parse(store.getMeta("source_projects") ?? "[]");
    const row = store.db.prepare("SELECT source_id FROM sources WHERE source_id=?").get(this.id);
    if (!row) {
      store.db.prepare("INSERT INTO sources(source_id,fingerprint,anchors_json,project_ids_json,generation,first_seen_at,last_seen_at) VALUES(?,?,?,?,?,?,?)").run(this.id, "stable-ids", JSON.stringify(this.anchors), JSON.stringify(this.projectIds), this.generation, Date.now(), Date.now());
    }
  }
  store;
  id;
  generation;
  anchors;
  projectIds;
  changed = false;
  readsBlocked = false;
  get sourceId() {
    return this.id;
  }
  get generationValue() {
    return this.generation;
  }
  get stableAnchors() {
    return [...this.anchors];
  }
  get stableProjects() {
    return [...this.projectIds];
  }
  capture() {
    return this.generation;
  }
  isValid(generation) {
    return generation === this.generation;
  }
  get readBlocked() {
    return this.readsBlocked;
  }
  /** Permission failure: stop every OpenCode read path and invalidate in-flight work. */
  blockReads() {
    this.readsBlocked = true;
    this.bump();
  }
  bump() {
    this.generation += 1;
    this.changed = true;
    this.store.setMeta("source_generation", String(this.generation));
    this.store.bumpAggregate("global");
    this.store.db.prepare("UPDATE sources SET generation=?, last_seen_at=? WHERE source_id=?").run(this.generation, Date.now(), this.id);
    return this.generation;
  }
  /**
   * Rotate to a brand-new namespace. Old rows, jobs and chains stay in their
   * old namespace and can never be resumed under the new source.
   */
  rotate(sessionIds, projectIds) {
    const oldId = this.id;
    const newId = (0, import_node_crypto3.randomUUID)();
    const anchors = [...new Set(sessionIds)].sort().slice(0, 8);
    const projects = [...new Set(projectIds)].sort();
    const generation = this.generation + 1;
    this.store.rotateSource(oldId, newId, anchors, projects, generation);
    this.id = newId;
    this.generation = generation;
    this.anchors = anchors;
    this.projectIds = projects;
    this.changed = true;
    return { oldId, newId, generation, anchors, projects };
  }
  /**
   * Record the host's stable identity. Returns true when the identity no longer
   * matches the current namespace (project mismatch or ambiguous/overlapping
   * anchors), in which case a new source namespace has been created.
   */
  registerStable(sessionIds, projectIds) {
    const ids = [...new Set(sessionIds)].filter((id) => !!id);
    const projects = [...new Set(projectIds)].sort();
    if (this.anchors.length === 0) {
      if (ids.length === 0) return false;
      this.anchors = [...ids].sort().slice(0, 8);
      this.projectIds = projects;
      this.store.setMeta("source_anchors", JSON.stringify(this.anchors));
      this.store.setMeta("source_projects", JSON.stringify(this.projectIds));
      this.store.db.prepare("UPDATE sources SET anchors_json=?, project_ids_json=?, last_seen_at=? WHERE source_id=?").run(JSON.stringify(this.anchors), JSON.stringify(this.projectIds), Date.now(), this.id);
      return false;
    }
    const stable = ids.filter((id) => this.anchors.includes(id));
    const projectMismatch = JSON.stringify(projects) !== JSON.stringify(this.projectIds);
    const ambiguous = stable.length === 0 || this.anchors.length > 1 && stable.length < 2;
    if (projectMismatch || ambiguous) {
      this.rotate(ids, projects);
      return true;
    }
    return false;
  }
};

// src/service/schemas.ts
var obj = (value) => value && typeof value === "object" ? value : {};
var intOrNull = (value) => typeof value === "number" && Number.isFinite(value) ? value : null;
var strOrNull = (value) => typeof value === "string" ? value : null;
function normalizeModelRef(value) {
  const m = obj(value);
  if (typeof m.id !== "string" || typeof m.providerID !== "string") return null;
  const ref = { id: m.id, providerID: m.providerID };
  if (typeof m.variant === "string") ref.variant = m.variant;
  return ref;
}
function normalizeTokens(value) {
  const t = obj(value);
  const cache = obj(t.cache);
  return {
    input: intOrNull(t.input),
    output: intOrNull(t.output),
    reasoning: intOrNull(t.reasoning),
    cacheRead: intOrNull(cache.read),
    cacheWrite: intOrNull(cache.write)
  };
}
function normalizeTiming(value) {
  const t = obj(value);
  return {
    created: intOrNull(t.created),
    firstToken: intOrNull(t.firstToken),
    streamed: intOrNull(t.streamed),
    completed: intOrNull(t.completed)
  };
}
function normalizeParts(value) {
  if (!Array.isArray(value)) return [];
  const parts = [];
  const emptyTime = { created: null, ran: null, completed: null };
  for (const part of value) {
    if (!part || typeof part !== "object") continue;
    const p = obj(part);
    const type = strOrNull(p.type) ?? "unknown";
    const id = strOrNull(p.id);
    if (type !== "tool" || !id) {
      parts.push({
        type,
        id: null,
        name: null,
        time: emptyTime,
        status: null,
        executed: 0,
        errorType: null,
        errorStatus: null
      });
      continue;
    }
    const time = obj(p.time);
    const state = obj(p.state);
    const error = obj(p.error);
    parts.push({
      type,
      id,
      name: strOrNull(p.name),
      time: {
        created: intOrNull(time.created),
        ran: intOrNull(time.ran),
        completed: intOrNull(time.completed)
      },
      status: strOrNull(state.status),
      executed: p.executed === true ? 1 : 0,
      errorType: strOrNull(error.type),
      errorStatus: intOrNull(error.status) ?? intOrNull(state.status)
    });
  }
  return parts;
}
function normalizeMessage(value) {
  const wrapper = obj(value);
  const info = wrapper.info ? obj(wrapper.info) : wrapper;
  const id = strOrNull(info.id);
  if (!id) return null;
  const error = obj(info.error);
  const retry = obj(info.retry);
  return {
    id,
    role: strOrNull(info.role) ?? strOrNull(info.type),
    agent: strOrNull(info.agent),
    model: normalizeModelRef(info.model),
    cost: intOrNull(info.cost),
    tokens: normalizeTokens(info.tokens),
    timing: normalizeTiming(info.time),
    finish: strOrNull(info.finish),
    errorType: strOrNull(error.type),
    errorStatus: intOrNull(error.status) ?? intOrNull(info.errorStatus),
    retryAttempt: intOrNull(retry.attempt),
    retryAt: intOrNull(retry.time) ?? intOrNull(retry.at),
    parts: normalizeParts(wrapper.parts ?? info.content ?? wrapper.content)
  };
}
function normalizeSession(value) {
  const wrapper = obj(value);
  const s = wrapper.info ? obj(wrapper.info) : wrapper;
  const id = strOrNull(s.id);
  if (!id) return null;
  const tokens = normalizeTokens(s.tokens);
  return {
    id,
    parentId: strOrNull(s.parentID),
    projectId: strOrNull(s.projectID),
    createdAt: intOrNull(obj(s.time).created),
    // Activity is derived only from allowlisted lifecycle events; never from
    // time.updated (which may be a metadata refresh).
    activityAt: null,
    // Floor dialect: archived:boolean. 2.8 dialect: time.archived finite
    // timestamp (including 0). time.updated is never archive/activity time.
    archived: s.archived === true || intOrNull(obj(s.time).archived) !== null ? 1 : 0,
    costUsd: intOrNull(s.cost),
    tokens,
    // A missing time.updated is unknown, not "now"; never fabricate timestamps.
    observedAt: intOrNull(obj(s.time).updated),
    metadataObservedAt: intOrNull(obj(s.time).updated)
  };
}
function normalizeEvent(value) {
  const e = obj(value);
  const type = strOrNull(e.type) ?? strOrNull(e.event);
  if (!type) return null;
  const properties = obj(e.properties);
  const error = obj(e.error);
  return {
    type,
    eventId: strOrNull(e.id) ?? strOrNull(e.eventID) ?? strOrNull(properties.id),
    sessionId: strOrNull(e.sessionID) ?? strOrNull(properties.sessionID),
    assistantMessageId: strOrNull(e.assistantMessageID) ?? strOrNull(properties.assistantMessageID),
    attempt: intOrNull(e.attempt) ?? intOrNull(properties.attempt),
    // An absent event timestamp stays unknown; dedupe uses key fields, never
    // a fabricated clock that would leak into activity or DTOs.
    at: intOrNull(e.time) ?? intOrNull(properties.time),
    errorType: strOrNull(error.type) ?? strOrNull(e.errorType),
    errorStatus: intOrNull(error.status) ?? intOrNull(e.status),
    tokens: (() => {
      const raw = e.tokens ?? properties.tokens;
      return raw ? normalizeTokens(raw) : null;
    })(),
    costUsd: intOrNull(e.cost) ?? intOrNull(properties.cost),
    status: strOrNull(e.status) ?? strOrNull(properties.status) ?? strOrNull(e.finish)
  };
}

// src/service/ingest.ts
function extractStep(message, sessionId) {
  if (message.role !== "assistant") return null;
  const failed = message.errorType !== null || /error|failed/i.test(message.finish ?? "");
  const fields = {
    sessionId,
    messageId: message.id,
    timing: message.timing,
    tokens: message.tokens,
    cost: message.cost,
    agent: message.agent,
    model: message.model,
    finish: message.finish,
    error: message.errorType,
    errorStatus: message.errorStatus,
    retry: message.retryAttempt,
    retryAt: message.retryAt
  };
  return {
    messageId: message.id,
    sessionId,
    turnId: null,
    // Stage 1 does not backfill turn boundaries
    agent: message.agent ?? "Unknown",
    providerId: message.model?.providerID ?? null,
    modelId: message.model?.id ?? null,
    modelVariant: message.model?.variant ?? null,
    timing: message.timing,
    tokens: message.tokens,
    costUsd: message.cost,
    costSource: message.cost !== null ? "assistant_message" : null,
    costKind: message.cost !== null ? "reported_or_estimated" : null,
    finish: message.finish,
    errorType: failed ? message.errorType ?? "assistant_step_failed" : null,
    errorStatus: message.errorStatus,
    retryAttempt: message.retryAttempt,
    retryAt: message.retryAt,
    fieldHash: hashFields(fields)
  };
}
function extractTools(message, sessionId) {
  return message.parts.filter((part) => part.type === "tool" && part.id).map((part) => ({
    messageId: message.id,
    toolId: part.id,
    name: part.name,
    createdAt: part.time.created,
    ranAt: part.time.ran,
    completedAt: part.time.completed,
    status: part.status,
    executed: part.executed,
    errorType: part.errorType,
    errorStatus: part.errorStatus
  }));
}
function isNormalizedSession(value) {
  if (!value || typeof value !== "object") return false;
  const candidate = value;
  const tokens = candidate.tokens;
  return typeof candidate.id === "string" && ("costUsd" in candidate || !!tokens && "cacheRead" in tokens);
}
function extractMessageExtras(message, sessionId) {
  const extras = {};
  if (message.role === "user" && message.timing.created !== null) {
    extras.users = [{ id: message.id, createdAt: message.timing.created }];
  }
  if (message.role === "compaction") {
    extras.compactions = [{
      messageId: message.id,
      observedAt: message.timing.completed ?? message.timing.created,
      tokens: message.tokens,
      cost: message.cost
    }];
  }
  if (message.retryAttempt !== null) {
    extras.retries = [{
      recordId: `retry:${message.id}:${message.retryAttempt}`,
      eventId: null,
      messageId: message.id,
      attempt: message.retryAttempt,
      scheduledAt: message.retryAt,
      errorType: message.errorType,
      errorStatus: message.errorStatus
    }];
  }
  return extras;
}
function sessionSnapshot(info) {
  const normalized = isNormalizedSession(info) ? info : normalizeSession(info);
  if (!normalized) return null;
  return {
    sessionId: normalized.id,
    parentId: normalized.parentId,
    projectId: normalized.projectId,
    createdAt: normalized.createdAt,
    activityAt: null,
    // only real user/assistant/execution activity updates this in the service
    archived: normalized.archived,
    deleted: 0,
    historyState: "recent",
    indexedCount: 0,
    oldestIndexedAt: null,
    newestIndexedAt: null,
    liveCaptureStart: null,
    costUsd: normalized.costUsd,
    input: normalized.tokens.input,
    output: normalized.tokens.output,
    reasoning: normalized.tokens.reasoning,
    cacheRead: normalized.tokens.cacheRead,
    cacheWrite: normalized.tokens.cacheWrite,
    observedAt: normalized.observedAt,
    metadataObservedAt: normalized.metadataObservedAt
  };
}

// src/service/decode.ts
function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
var invalid = () => {
  throw new OpenCodeError(TRANSPORT_ERRORS.INVALID_RESPONSE);
};
var nonEmptyId = (value) => typeof value === "string" && value.length > 0;
function decodeSessionDetail(payload, expectedSessionId) {
  if (!isPlainObject(payload)) return invalid();
  if (Object.prototype.hasOwnProperty.call(payload, "data")) {
    const data = payload.data;
    if (!isPlainObject(data) || !nonEmptyId(data.id) || data.id !== expectedSessionId) return invalid();
    return data;
  }
  if (!nonEmptyId(payload.id) || payload.id !== expectedSessionId) return invalid();
  return payload;
}
function decodeSessionPage(payload) {
  if (!isPlainObject(payload) || !Array.isArray(payload.data) || !isPlainObject(payload.cursor)) return invalid();
  const next = payload.cursor.next;
  const previous = payload.cursor.previous;
  if (!(next === null || typeof next === "string")) return invalid();
  if (previous !== void 0 && !(previous === null || typeof previous === "string")) return invalid();
  for (const item of payload.data) {
    if (!isPlainObject(item) || !nonEmptyId(item.id)) return invalid();
  }
  return { items: payload.data, nextCursor: next };
}
function decodeMessageDetail(payload, expectedMessageId) {
  if (!isPlainObject(payload)) return invalid();
  if (Object.prototype.hasOwnProperty.call(payload, "data")) {
    const data = payload.data;
    if (!isPlainObject(data) || !nonEmptyId(data.id) || data.id !== expectedMessageId) return invalid();
    return data;
  }
  if (!nonEmptyId(payload.id) || payload.id !== expectedMessageId) return invalid();
  return payload;
}
function decodeMessagePage(payload) {
  if (!isPlainObject(payload) || !Array.isArray(payload.data) || !isPlainObject(payload.cursor)) return invalid();
  const next = payload.cursor.next;
  const previous = payload.cursor.previous;
  if (!(next === null || typeof next === "string")) return invalid();
  if (previous !== void 0 && !(previous === null || typeof previous === "string")) return invalid();
  for (const row of payload.data) {
    if (!isPlainObject(row)) return invalid();
    const info = Object.prototype.hasOwnProperty.call(row, "info") ? row.info : void 0;
    const id = info !== void 0 ? isPlainObject(info) ? info.id : void 0 : row.id;
    if (!nonEmptyId(id)) return invalid();
  }
  return { data: payload.data, cursor: { next, ...previous !== void 0 ? { previous } : {} } };
}

// src/service/live.ts
var fallbackLocalNonce = 0;
var MAX_COMPLETED_READS = 512;
var MAX_PAUSED_FRAMES = 256;
var FILTER_TYPES = [
  "session.created",
  "session.deleted",
  "session.archived",
  "session.unarchived",
  "session.agent.selected",
  "session.model.selected",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.started",
  "session.step.first-token",
  "session.step.streamed",
  "session.step.ended",
  "session.step.failed",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.retry.scheduled",
  "session.compaction.ended",
  "session.usage.updated",
  "session.status",
  "session.idle"
];
var FALLBACK_TYPES = [
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.retry.scheduled",
  "session.created",
  "session.deleted",
  "session.archived",
  "session.unarchived",
  "session.compaction.ended",
  "session.usage.updated",
  "session.status",
  "session.idle"
];
var RECONCILE_TYPES = /* @__PURE__ */ new Set(["session.usage.updated", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);
var EXECUTION_ACTIVITY_TYPES = /* @__PURE__ */ new Set([
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted"
]);
var FINAL_STEP_TYPES = /* @__PURE__ */ new Set(["session.step.ended", "session.step.failed"]);
var LIFECYCLE_TYPES = /* @__PURE__ */ new Set(["session.created", "session.deleted", "session.archived", "session.unarchived"]);
var LIVE_EVENT_TYPES = /* @__PURE__ */ new Set([
  "session.retry.scheduled",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.execution.succeeded"
]);
var LiveCapture = class {
  constructor(client, store, source, hooks, options = {}) {
    this.client = client;
    this.store = store;
    this.source = source;
    this.hooks = hooks;
    this.inactivityMs = options.inactivityMs ?? 2e4;
    this.maxTransferBytes = options.maxTransferBytes ?? MAX_TRANSFER_BYTES;
    this.localNonce = typeof store.allocateLocalNonce === "function" ? store.allocateLocalNonce() : ++fallbackLocalNonce;
  }
  client;
  store;
  source;
  hooks;
  controller = null;
  running = false;
  retries = 0;
  /** One entry per source/session/message, tagged with the generation that started it. */
  inFlight = /* @__PURE__ */ new Map();
  /** Bounded LRU dedupe: a completed final-message step is not fetched again, regardless of generation. */
  completedReads = /* @__PURE__ */ new Set();
  markReadCompleted(key) {
    this.completedReads.add(key);
    if (this.completedReads.size > MAX_COMPLETED_READS) {
      const oldest = this.completedReads.values().next().value;
      if (oldest !== void 0) this.completedReads.delete(oldest);
    }
  }
  backoff = [1e3, 2e3, 4e3, 8e3, 3e4];
  firstCommitSeen = false;
  /** Set only by the shared generation-checked resolution routine. */
  sourceResolutionGeneration = null;
  streamReady = false;
  resyncComplete = false;
  watched = /* @__PURE__ */ new Map();
  dirty = /* @__PURE__ */ new Set();
  resyncRequired = /* @__PURE__ */ new Set();
  lastSafety = /* @__PURE__ */ new Map();
  MAX_DIRTY = 256;
  reconnectTimers = /* @__PURE__ */ new Set();
  resyncTimers = /* @__PURE__ */ new Set();
  resyncRetryCounts = /* @__PURE__ */ new Map();
  /** Persisted per-instance identity plus sequence for ID-less, time-less events. */
  localNonce;
  observationSeq = 0;
  readAbort = null;
  safetyTimer = null;
  filterTypes = [...FILTER_TYPES];
  historyOnly = false;
  eventGapCount = 0;
  lastEventAt = null;
  lastResyncAt = null;
  /** Frames received before initial source resolution are held, never applied. */
  framesPaused = false;
  pausedFrames = [];
  inactivityMs;
  maxTransferBytes;
  get isRunning() {
    return this.running;
  }
  /** Explicit readiness gate: live requires an established stream AND completed resync. */
  get readyForLive() {
    return this.running && this.sourceResolutionGeneration === this.source.capture() && this.streamReady && this.resyncComplete && this.resyncRequired.size === 0 && !this.source.readBlocked && !this.historyOnly;
  }
  /** Called only by the shared resolution routine after a current-generation success. */
  setSourceResolutionGeneration(generation) {
    this.sourceResolutionGeneration = generation;
  }
  get queueDepth() {
    return this.dirty.size;
  }
  get dirtySessions() {
    return [...this.dirty];
  }
  get watchedSessions() {
    return [...this.watched.keys()];
  }
  get captureMode() {
    return this.source.readBlocked ? "permission_required" : this.historyOnly ? "history_only" : "live";
  }
  get permissionRequired() {
    return this.source.readBlocked;
  }
  get resyncSessions() {
    return [...this.resyncRequired];
  }
  /** Panel requests renew a 10-minute lease; expired leases stop safety reconciliation. */
  watch(sessionId) {
    this.watched.set(sessionId, Date.now() + 10 * 6e4);
  }
  markDirty(sessionId) {
    if (this.dirty.size >= this.MAX_DIRTY) {
      this.resyncRequired.add(sessionId);
      return;
    }
    this.dirty.add(sessionId);
  }
  safetyReconciliation() {
    const now = Date.now();
    for (const [sessionId, expiresAt] of this.watched) {
      if (expiresAt <= now) {
        this.watched.delete(sessionId);
        continue;
      }
      if (now - (this.lastSafety.get(sessionId) ?? 0) < 6e4) continue;
      this.lastSafety.set(sessionId, now);
      this.hooks.onReconcile(sessionId);
    }
  }
  start() {
    if (this.running) return;
    this.running = true;
    this.safetyTimer = setInterval(() => this.safetyReconciliation(), 3e4);
    this.safetyTimer.unref?.();
    void this.connect();
  }
  stop() {
    this.running = false;
    this.streamReady = false;
    this.resyncComplete = false;
    this.firstCommitSeen = false;
    this.sourceResolutionGeneration = null;
    if (this.safetyTimer) clearInterval(this.safetyTimer);
    this.safetyTimer = null;
    for (const timer of this.reconnectTimers) clearTimeout(timer);
    this.reconnectTimers.clear();
    for (const timer of this.resyncTimers) clearTimeout(timer);
    this.resyncTimers.clear();
    this.readAbort?.abort();
    this.readAbort = null;
    this.controller?.abort();
    this.controller = null;
  }
  /** Hold frames until the initial source resolution is committed. */
  pauseFrames() {
    this.framesPaused = true;
  }
  /** Apply buffered frames only if their captured source/generation is still current. */
  resumeFrames() {
    this.framesPaused = false;
    const buffered = this.pausedFrames.splice(0, this.pausedFrames.length);
    for (const item of buffered) void this.handleFrame(item.frame, item.generation, item.sourceId);
  }
  /** Drop the old stream/readers and re-establish the SSE subscription after a namespace rotation. */
  restartForSourceRotation() {
    this.stop();
    this.historyOnly = false;
    this.filterTypes = [...FILTER_TYPES];
    this.completedReads.clear();
    this.pausedFrames.length = 0;
    this.clearRotationState();
    this.start();
  }
  /** Remove all source-scoped transient state so nothing from the old namespace survives. */
  clearRotationState() {
    this.dirty.clear();
    this.resyncRequired.clear();
    this.watched.clear();
    this.lastSafety.clear();
    this.resyncRetryCounts.clear();
    this.inFlight.clear();
    this.lastEventAt = null;
    this.eventGapCount = 0;
    this.firstCommitSeen = false;
    this.sourceResolutionGeneration = null;
    this.retries = 0;
  }
  completeInitialResync() {
    this.resyncComplete = true;
    this.emitState();
  }
  markResynced(sessionId) {
    this.resyncRequired.delete(sessionId);
    this.dirty.delete(sessionId);
    this.resyncRetryCounts.delete(sessionId);
  }
  /** Ordinary commits may clear the dirty flag, never resync ownership. */
  markProcessed(sessionId) {
    this.dirty.delete(sessionId);
    this.resyncRetryCounts.delete(sessionId);
  }
  emitState() {
    if (!this.running) return;
    if (this.historyOnly) this.hooks.onCaptureState?.("history_only");
    else if (!this.resyncComplete && !this.streamReady) this.hooks.onCaptureState?.("reconnecting");
    else if (!this.readyForLive) this.hooks.onCaptureState?.("catching_up");
    else this.hooks.onCaptureState?.("live");
  }
  resetAfterClear() {
    this.streamReady = false;
    this.resyncComplete = false;
    this.firstCommitSeen = false;
    this.historyOnly = false;
    this.filterTypes = [...FILTER_TYPES];
    this.sourceResolutionGeneration = null;
    this.completedReads.clear();
    this.inFlight.clear();
    this.dirty.clear();
    this.resyncRequired.clear();
    this.watched.clear();
    this.lastSafety.clear();
    this.resyncRetryCounts.clear();
    for (const timer of this.resyncTimers) clearTimeout(timer);
    this.resyncTimers.clear();
    this.readAbort?.abort();
    this.readAbort = null;
    this.hooks.onCaptureState?.("catching_up");
  }
  scheduleReconnect() {
    if (!this.running || this.historyOnly) return;
    const base = this.backoff[Math.min(this.retries, this.backoff.length - 1)];
    const delay = base + Math.floor(Math.random() * 250);
    this.retries += 1;
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(timer);
      if (this.running && !this.source.readBlocked) void this.connect();
    }, delay);
    timer.unref?.();
    this.reconnectTimers.add(timer);
  }
  async connect() {
    if (this.historyOnly || this.source.readBlocked) return;
    const generation = this.source.capture();
    const sourceId = this.source.sourceId;
    const readAbort = new AbortController();
    this.readAbort = readAbort;
    const controller = new AbortController();
    this.controller = controller;
    const releaseSlot = await this.client.acquireSlot();
    const openStream = async (types) => {
      const query = types.map((type) => `types=${encodeURIComponent(type)}`).join("&");
      let headerTimedOut = false;
      const headerTimer = setTimeout(() => {
        headerTimedOut = true;
        controller.abort();
      }, this.inactivityMs);
      try {
        return await fetch(new URL(`/api/event?${query}`, this.client.baseUrl.replace(/\/+$/, "") + "/").href, {
          headers: { Authorization: `Bearer ${this.client.token}`, Accept: "text/event-stream" },
          redirect: "error",
          signal: controller.signal
        });
      } catch (error) {
        if (headerTimedOut) throw new OpenCodeError(TRANSPORT_ERRORS.SSE_HEADER_INACTIVITY);
        if (controller.signal.aborted) throw new OpenCodeError(TRANSPORT_ERRORS.ABORT);
        const classified = classifyTransportError(error);
        if (classified) throw new OpenCodeError(classified);
        throw error;
      } finally {
        clearTimeout(headerTimer);
      }
    };
    const unsupportedStream = () => {
      this.historyOnly = true;
      this.streamReady = false;
      this.hooks.onCaptureState?.("history_only");
    };
    try {
      let response = await openStream(this.filterTypes);
      if (response.status === 401 || response.status === 403) {
        this.source.blockReads();
        this.hooks.onPermissionRequired?.("permission_required");
        return;
      }
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        unsupportedStream();
        return;
      }
      if (response.status === 400 && this.filterTypes.join(",") !== FALLBACK_TYPES.join(",")) {
        this.filterTypes = [...FALLBACK_TYPES];
        response = await openStream(this.filterTypes);
        if (response.status === 401 || response.status === 403) {
          this.source.blockReads();
          this.hooks.onPermissionRequired?.("permission_required");
          return;
        }
        if (response.status === 404 || response.status === 405 || response.status === 501) {
          unsupportedStream();
          return;
        }
      }
      if (response.status === 400) {
        unsupportedStream();
        return;
      }
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        unsupportedStream();
        return;
      }
      if (!response.ok) throw new OpenCodeError(`SSE_${response.status}`);
      this.streamReady = true;
      if (this.resyncComplete) await new Promise((resolve) => setTimeout(resolve, 75));
      this.emitState();
      this.retries = 0;
      const reader = response.body?.getReader();
      if (!reader) throw new Error("SSE_NO_BODY");
      const decoder = new TextDecoder();
      let buffer = "";
      let bytes = 0;
      let gap = false;
      let idle;
      let idleReject = null;
      const idlePromise = new Promise((_, reject) => {
        idleReject = reject;
      });
      const resetIdle = () => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => idleReject?.(new OpenCodeError(TRANSPORT_ERRORS.SSE_INACTIVITY)), this.inactivityMs);
      };
      resetIdle();
      try {
        while (this.running) {
          const { value, done } = await Promise.race([reader.read(), idlePromise]);
          if (done) {
            gap = true;
            break;
          }
          resetIdle();
          bytes += value.byteLength;
          if (bytes > this.maxTransferBytes) {
            gap = true;
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? "";
          for (const frame of frames) this.enqueueFrame(frame, generation, sourceId);
        }
      } finally {
        if (idle) clearTimeout(idle);
        await reader.cancel().catch(() => {
        });
      }
      if (gap && this.running) await this.recoverFromGap();
    } catch {
      if (this.running) await this.recoverFromGap();
    } finally {
      releaseSlot();
      if (this.controller === controller) this.controller = null;
      if (this.running) this.scheduleReconnect();
    }
  }
  async recoverFromGap() {
    if (!this.running || this.source.readBlocked) return;
    this.eventGapCount += 1;
    this.readAbort?.abort();
    this.readAbort = null;
    try {
      if (typeof this.source.bump === "function") this.source.bump();
    } catch {
      return;
    }
    this.streamReady = false;
    this.resyncComplete = false;
    this.emitState();
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (this.hooks.onReconnectResolve && !await this.hooks.onReconnectResolve()) {
      return;
    }
    for (const sessionId of this.watched.keys()) this.resyncRequired.add(sessionId);
    for (const sessionId of this.dirty) this.resyncRequired.add(sessionId);
    const captured = this.source.capture();
    const resyncAbort = new AbortController();
    let allCommitted = true;
    for (const sessionId of [...this.resyncRequired]) {
      const committed = await this.resyncTail(sessionId, captured, resyncAbort.signal);
      this.hooks.onReconcile(sessionId);
      if (!committed || !this.source.isValid(captured)) {
        allCommitted = false;
        this.scheduleResyncRetry(sessionId);
      }
    }
    if (allCommitted && this.resyncRequired.size === 0) {
      this.resyncComplete = true;
      this.lastResyncAt = Date.now();
      this.hooks.onResync?.();
      this.emitState();
    }
  }
  /** Bounded automatic retry for a failed resync; each attempt uses a fresh generation/signal. */
  scheduleResyncRetry(sessionId) {
    const attempts = this.resyncRetryCounts.get(sessionId) ?? 0;
    if (attempts >= 5 || !this.running || this.source.readBlocked) return;
    this.resyncRetryCounts.set(sessionId, attempts + 1);
    const delay = Math.min(250 * (attempts + 1), 2e3);
    const timer = setTimeout(async () => {
      this.resyncTimers.delete(timer);
      if (!this.running || this.source.readBlocked) return;
      const generation = this.source.capture();
      const ok2 = await this.resyncTail(sessionId, generation, new AbortController().signal);
      this.hooks.onReconcile(sessionId);
      if (ok2 && this.source.isValid(generation) && this.resyncRequired.size === 0) {
        this.resyncComplete = true;
        this.lastResyncAt = Date.now();
        this.hooks.onResync?.();
        this.emitState();
      } else {
        this.scheduleResyncRetry(sessionId);
      }
    }, delay);
    timer.unref?.();
    this.resyncTimers.add(timer);
  }
  /** Generation-checked, paginated tail resync; clears resyncRequired only after a committed batch. */
  async resyncTail(sessionId, generation, signal) {
    let committedAny = false;
    const extras = { users: [], compactions: [], retries: [] };
    const activityTimes = [];
    try {
      let cursor = null;
      const seenCursors = /* @__PURE__ */ new Set();
      for (; ; ) {
        if (this.source.readBlocked) return false;
        const route = cursor ? `/api/session/${encodeURIComponent(sessionId)}/message?cursor=${encodeURIComponent(cursor)}&limit=50` : `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=50`;
        const result = decodeMessagePage(await this.client.get(route, signal));
        if (!this.source.isValid(generation)) return false;
        const rows = result.data;
        const extracted = [];
        let reachedKnownBoundary = false;
        for (const value of rows) {
          const message = normalizeMessage(value);
          if (!message) continue;
          const realActivity = message.role === "user" || message.role === "assistant";
          if (realActivity && message.timing.created !== null) activityTimes.push(message.timing.created);
          if (realActivity && message.timing.completed !== null) activityTimes.push(message.timing.completed);
          const messageExtras = extractMessageExtras(message, sessionId);
          if (messageExtras.users) extras.users.push(...messageExtras.users);
          if (messageExtras.compactions) extras.compactions.push(...messageExtras.compactions);
          if (messageExtras.retries) extras.retries.push(...messageExtras.retries);
          if (this.store.hasStep(this.source.sourceId, sessionId, message.id)) {
            reachedKnownBoundary = true;
            continue;
          }
          const step = extractStep(message, sessionId);
          if (!step) continue;
          extracted.push({ step, tools: extractTools(message, sessionId) });
        }
        const hasExtras = (extras.users?.length ?? 0) + (extras.compactions?.length ?? 0) + (extras.retries?.length ?? 0) > 0;
        if (extracted.length > 0 || activityTimes.length > 0 || hasExtras) {
          const committed = this.store.commitBackfillPage(
            this.source.sourceId,
            extracted.map((row) => ({ step: row.step, tools: row.tools })),
            sessionId,
            generation,
            () => this.source.capture(),
            activityTimes,
            { users: [...extras.users ?? []], compactions: [...extras.compactions ?? []], retries: [...extras.retries ?? []] }
          );
          if (!committed) return false;
          committedAny = true;
          extras.users = [];
          extras.compactions = [];
          extras.retries = [];
          activityTimes.length = 0;
        }
        if (reachedKnownBoundary) break;
        cursor = result?.cursor?.next ?? null;
        if (!cursor) break;
        if (seenCursors.has(cursor)) {
          this.resyncRequired.add(sessionId);
          return false;
        }
        seenCursors.add(cursor);
      }
      this.markResynced(sessionId);
      return true;
    } catch (error) {
      if (this.handlePermission(error)) return false;
      return committedAny && this.resyncRequired.size === 0;
    }
  }
  /** Entry point for decoded SSE frames; buffers them until source resolution completes. */
  enqueueFrame(frame, generation, sourceId) {
    if (!this.framesPaused) {
      void this.handleFrame(frame, generation, sourceId);
      return;
    }
    if (this.pausedFrames.length >= MAX_PAUSED_FRAMES) {
      this.pausedFrames.length = 0;
      for (const id of this.watched.keys()) this.resyncRequired.add(id);
      for (const id of this.dirty) this.resyncRequired.add(id);
      this.eventGapCount += 1;
      return;
    }
    this.pausedFrames.push({ frame, generation, sourceId });
  }
  async handleFrame(frame, generation, sourceId = this.source.sourceId) {
    if (!this.source.isValid(generation) || this.source.sourceId !== sourceId) return;
    let type = "";
    let data = "";
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("event:")) type = line.slice(6).trim();
      else if (line.startsWith("type:")) type = line.slice(5).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (!type || type === "server.connected") return;
    const event = normalizeEvent({ type, ...data ? safeParse(data) : {} });
    if (!event?.sessionId) return;
    this.lastEventAt = Date.now();
    const sessionId = event.sessionId;
    this.markDirty(sessionId);
    if (LIFECYCLE_TYPES.has(type)) await this.lifecycle(type, sessionId, generation);
    if (EXECUTION_ACTIVITY_TYPES.has(type)) {
      this.store.touchActivity(this.source.sourceId, sessionId, event.at, generation, () => this.source.capture());
    }
    if (LIVE_EVENT_TYPES.has(type)) {
      const recordId = event.eventId ?? `${type}:${sessionId}:local:${this.localNonce}:${generation}:${++this.observationSeq}`;
      this.store.addLiveEvent(
        this.source.sourceId,
        sessionId,
        recordId,
        event.eventId,
        type,
        event.at,
        event.errorType,
        event.errorStatus,
        generation,
        () => this.source.capture(),
        event.assistantMessageId,
        event.attempt
      );
      this.hooks.onSessionChanged(sessionId);
    }
    if (RECONCILE_TYPES.has(type)) this.hooks.onReconcile(sessionId);
    if (!FINAL_STEP_TYPES.has(type) || !event.assistantMessageId) return;
    await this.finalStep(generation, sessionId, event.assistantMessageId, event);
  }
  async lifecycle(type, sessionId, generation) {
    if (type === "session.deleted") {
      const affected = this.store.tombstoneTree(this.source.sourceId, sessionId, generation, () => this.source.capture());
      if (affected && this.source.isValid(generation)) {
        for (const id of affected) this.hooks.onSessionChanged(id);
      }
      return;
    }
    const captured = this.source.capture();
    try {
      const payload = await this.client.get(`/api/session/${encodeURIComponent(sessionId)}`, this.readAbort?.signal);
      if (!this.source.isValid(captured) || !this.source.isValid(generation)) return;
      const info = normalizeSession(decodeSessionDetail(payload, sessionId));
      if (!info) return;
      const snapshot = sessionSnapshot(info);
      if (!snapshot) return;
      if (type === "session.archived") snapshot.archived = 1;
      if (type === "session.unarchived") snapshot.archived = 0;
      const prior = this.store.sessionSnapshot(sessionId);
      snapshot.activityAt = prior?.activityAt ?? null;
      snapshot.indexedCount = prior?.indexedCount ?? 0;
      snapshot.historyState = prior?.historyState ?? "recent";
      snapshot.liveCaptureStart = prior?.liveCaptureStart ?? null;
      snapshot.metadataObservedAt = (prior?.metadataObservedAt ?? 0) + 1;
      const current = this.source.capture();
      this.store.upsertSession(this.source.sourceId, snapshot, current, captured);
      this.store.bumpAggregate(sessionId);
      this.store.bumpAggregate("global");
      this.hooks.onSessionChanged(sessionId);
    } catch (error) {
      if (this.handlePermission(error)) return;
    }
  }
  async finalStep(generation, sessionId, messageId, event) {
    if (this.source.readBlocked) return;
    const dedupeKey = `${this.source.sourceId}:${sessionId}:${messageId}`;
    if (this.completedReads.has(dedupeKey)) return;
    if (this.store.hasStep(this.source.sourceId, sessionId, messageId) && !this.store.isPartialStep(this.source.sourceId, sessionId, messageId)) {
      this.markReadCompleted(dedupeKey);
      return;
    }
    const inFlightKey = dedupeKey;
    const current = this.inFlight.get(inFlightKey);
    if (current) {
      if (current.generation === generation) {
        await current.promise;
        return;
      }
      const chained = current.promise.then(() => this.fetchAndCommit(generation, sessionId, messageId, dedupeKey, event)).finally(() => {
        if (this.inFlight.get(inFlightKey)?.promise === chained) this.inFlight.delete(inFlightKey);
      });
      this.inFlight.set(inFlightKey, { generation, promise: chained });
      await chained;
      return;
    }
    const task = this.fetchAndCommit(generation, sessionId, messageId, dedupeKey, event).finally(() => {
      if (this.inFlight.get(inFlightKey)?.promise === task) this.inFlight.delete(inFlightKey);
    });
    this.inFlight.set(inFlightKey, { generation, promise: task });
    await task;
  }
  async fetchAndCommit(generation, sessionId, messageId, dedupeKey, event = {
    type: "session.step.ended",
    eventId: null,
    sessionId,
    assistantMessageId: messageId,
    attempt: null,
    at: null,
    errorType: null,
    errorStatus: null,
    tokens: null,
    costUsd: null,
    status: null
  }) {
    const sourceId = this.source.sourceId;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.source.readBlocked) return;
      try {
        const payload = await this.readFinalMessage(sessionId, messageId, generation, sourceId);
        if (!this.source.isValid(generation)) return;
        const message = normalizeMessage(payload);
        if (!message) {
          await this.persistPartial(sourceId, sessionId, messageId, dedupeKey, event, generation);
          return;
        }
        const step = extractStep(message, sessionId);
        if (!step) return;
        step.eventType = event.type;
        step.eventTokens = event.tokens;
        step.eventCostUsd = event.costUsd;
        step.eventStatus = event.status;
        step.outcome = this.outcomeFromMessage(step, message, event);
        step.persistence = "authoritative";
        step.eventAt = event.at ?? null;
        const prior = this.store.sessionSnapshot(sessionId);
        const activityAt = message.timing.completed ?? message.timing.created ?? null;
        const snapshot = {
          sessionId,
          parentId: prior?.parentId ?? null,
          projectId: prior?.projectId ?? null,
          createdAt: prior?.createdAt ?? null,
          activityAt,
          archived: prior?.archived ?? 0,
          deleted: prior?.deleted ?? 0,
          historyState: prior?.historyState ?? "recent",
          indexedCount: (prior?.indexedCount ?? 0) + (this.store.hasStep(sourceId, sessionId, messageId) ? 0 : 1),
          oldestIndexedAt: prior?.oldestIndexedAt ?? activityAt,
          newestIndexedAt: activityAt ?? prior?.newestIndexedAt ?? null,
          liveCaptureStart: prior?.liveCaptureStart ?? activityAt ?? null,
          costUsd: prior?.costUsd ?? null,
          input: prior?.input ?? null,
          output: prior?.output ?? null,
          reasoning: prior?.reasoning ?? null,
          cacheRead: prior?.cacheRead ?? null,
          cacheWrite: prior?.cacheWrite ?? null,
          observedAt: prior?.observedAt ?? null,
          metadataObservedAt: prior?.metadataObservedAt ?? null
        };
        const committed = this.store.commitFinalStep(
          this.source.sourceId,
          step,
          extractTools(message, sessionId),
          snapshot,
          generation,
          () => this.source.capture()
        );
        if (!committed) return;
        this.markProcessed(sessionId);
        this.markReadCompleted(dedupeKey);
        if (!this.firstCommitSeen) {
          this.firstCommitSeen = true;
          this.hooks.onFirstCommit?.(sessionId);
          this.emitState();
        }
        this.hooks.onSessionChanged(sessionId);
        return;
      } catch (error) {
        if (this.handlePermission(error)) return;
        if (attempt === 2) {
          await this.persistPartial(sourceId, sessionId, messageId, dedupeKey, event, generation);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
  }
  /** Authoritative outcome comes from message finish/error plus the final event status. */
  outcomeFromMessage(step, message, event) {
    const finish = (message?.finish ?? step.finish ?? "").toLowerCase();
    const status = (event.status ?? "").toLowerCase();
    if (finish.includes("interrupt") || status.includes("interrupt")) return "interrupted";
    if (message?.errorType !== null && message?.errorType !== void 0) return "failed";
    if (finish.includes("fail") || status.includes("fail")) return "failed";
    if (step.timing.firstToken === null && !finish && !status) return "timing_unavailable";
    return "completed";
  }
  /** A JSON 401/403 has the same read-stopping effect as an SSE 401/403. */
  handlePermission(error) {
    const code = error?.code;
    if (code !== "PERMISSION_REQUIRED") return false;
    this.source.blockReads();
    this.hooks.onPermissionRequired?.("permission_required");
    return true;
  }
  /** Persist event-derived partial metrics without permanently closing the read. */
  async persistPartial(sourceId, sessionId, messageId, dedupeKey, event, generation) {
    const partial = this.partialStepFromEvent(event, sessionId, messageId);
    if (!partial) return;
    const prior = this.store.sessionSnapshot(sessionId);
    const alreadyCounted = this.store.hasStep(sourceId, sessionId, messageId);
    const snapshot = prior ? {
      ...prior,
      sessionId,
      activityAt: event.at ?? prior.activityAt,
      indexedCount: (prior.indexedCount ?? 0) + (alreadyCounted ? 0 : 1),
      historyState: "partial"
    } : {
      sessionId,
      parentId: null,
      projectId: null,
      createdAt: null,
      activityAt: event.at ?? null,
      archived: 0,
      deleted: 0,
      historyState: "partial",
      indexedCount: alreadyCounted ? 0 : 1,
      oldestIndexedAt: event.at ?? null,
      newestIndexedAt: event.at ?? null,
      liveCaptureStart: null,
      costUsd: null,
      input: null,
      output: null,
      reasoning: null,
      cacheRead: null,
      cacheWrite: null,
      observedAt: null,
      metadataObservedAt: null
    };
    const committed = this.store.commitFinalStep(sourceId, partial, [], snapshot, generation, () => this.source.capture());
    if (!committed) return;
    this.store.setSessionHistoryState(sourceId, sessionId, false);
    void dedupeKey;
    this.firstCommitSeen = true;
    this.hooks.onFirstCommit?.(sessionId);
    this.hooks.onSessionChanged(sessionId);
    this.emitState();
  }
  /** Build a partial, explicitly-labeled step from allowlisted final-event fields. */
  partialStepFromEvent(event, sessionId, messageId) {
    const tokens = event.tokens ?? {
      input: null,
      output: null,
      reasoning: null,
      cacheRead: null,
      cacheWrite: null
    };
    const interrupted = event.type.includes("interrupted") || (event.status ?? "").includes("interrupted");
    const failed = !interrupted && (event.type.includes("failed") || event.errorType !== null);
    const outcome = interrupted ? "interrupted" : failed ? "failed" : "timing_unavailable";
    return {
      messageId,
      sessionId,
      turnId: null,
      agent: null,
      providerId: null,
      modelId: null,
      modelVariant: null,
      timing: { created: null, firstToken: null, streamed: null, completed: null },
      tokens,
      costUsd: event.costUsd,
      costSource: null,
      costKind: null,
      finish: event.status,
      errorType: event.errorType ?? (failed ? "assistant_step_unavailable" : null),
      errorStatus: event.errorStatus,
      eventType: event.type,
      eventTokens: event.tokens,
      eventCostUsd: event.costUsd,
      eventStatus: event.status,
      outcome,
      persistence: "partial",
      eventAt: event.at ?? null,
      fieldHash: hashFields(["partial-live-event", event.type, messageId, event.at, event.eventId, event.costUsd, tokens])
    };
  }
  /** Prefer the single-message read; on cap/413 restart the list fallback at 50→10→1. */
  async readFinalMessage(sessionId, messageId, generation, sourceId) {
    const stale = () => typeof this.source.isValid === "function" && !this.source.isValid(generation) || !!this.source.sourceId && !!sourceId && this.source.sourceId !== sourceId;
    try {
      const single = await this.client.get(`/api/session/${encodeURIComponent(sessionId)}/message/${encodeURIComponent(messageId)}`, this.readAbort?.signal);
      return stale() ? null : decodeMessageDetail(single, messageId);
    } catch (error) {
      if (this.handlePermission(error)) return null;
      const code = error?.code;
      const status = error?.status;
      if (!code || !["NOT_FOUND", "SOURCE_UNAVAILABLE", "CAP_EXCEEDED", "TRANSFER_CAP_EXCEEDED"].includes(code)) {
        if (status !== 413) throw error;
      }
      for (const limit of [50, 10, 1]) {
        try {
          let cursor = null;
          const seenCursors = /* @__PURE__ */ new Set();
          for (; ; ) {
            const route = cursor ? `/api/session/${encodeURIComponent(sessionId)}/message?cursor=${encodeURIComponent(cursor)}&limit=${limit}` : `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=${limit}`;
            const result = decodeMessagePage(await this.client.get(route, this.readAbort?.signal));
            if (stale()) return null;
            const rows = result.data;
            const found = rows.find((row) => {
              const value = row;
              return value?.id === messageId || value?.info?.id === messageId;
            });
            if (found) return found;
            cursor = result?.cursor?.next ?? null;
            if (!cursor) break;
            if (seenCursors.has(cursor)) break;
            seenCursors.add(cursor);
          }
        } catch (pageError) {
          const pageCode = pageError?.code;
          const pageStatus = pageError?.status;
          if (pageCode === "CAP_EXCEEDED" || pageCode === "TRANSFER_CAP_EXCEEDED" || pageStatus === 413) {
            continue;
          }
          return null;
        }
      }
      if (stale()) return null;
      this.store.setSessionHistoryState(sourceId, sessionId, false);
      return null;
    }
  }
};
function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

// src/service/reconcile.ts
var Reconciler = class {
  constructor(client, store, source, onChanged, onPermissionRequired = () => {
  }) {
    this.client = client;
    this.store = store;
    this.source = source;
    this.onChanged = onChanged;
    this.onPermissionRequired = onPermissionRequired;
  }
  client;
  store;
  source;
  onChanged;
  onPermissionRequired;
  timers = /* @__PURE__ */ new Map();
  schedule(sessionId) {
    if (this.timers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      void this.refresh(sessionId);
    }, 400);
    this.timers.set(sessionId, timer);
  }
  async refresh(sessionId) {
    if (this.source.readBlocked) return;
    const generation = this.source.capture();
    try {
      const payload = await this.client.get(`/api/session/${encodeURIComponent(sessionId)}`);
      if (!this.source.isValid(generation)) return;
      const current = this.source.capture();
      const info = normalizeSession(decodeSessionDetail(payload, sessionId));
      if (!info) return;
      const snapshot = sessionSnapshot(info);
      if (!snapshot) return;
      const prior = this.store.sessionSnapshot(sessionId);
      snapshot.activityAt = prior?.activityAt ?? null;
      snapshot.liveCaptureStart = prior?.liveCaptureStart ?? null;
      snapshot.indexedCount = prior?.indexedCount ?? 0;
      snapshot.historyState = prior?.historyState ?? "recent";
      this.store.upsertSession(this.source.sourceId, snapshot, current, generation);
      this.store.bumpAggregate(sessionId);
      this.store.bumpAggregate("global");
      this.onChanged(sessionId);
    } catch (error) {
      if (error?.code === "PERMISSION_REQUIRED") {
        this.source.blockReads();
        this.onPermissionRequired();
      }
    }
  }
  stop() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
};

// node_modules/@openchamber/sdk/dist/scrollbar-style.js
var GUEST_SCROLLING_ATTRIBUTE = "data-oc-scrolling";
var GUEST_SCROLLBAR_CSS = `
:root {
  /* Quiet at rest like the app's own thumbs; hover gives a clear grab target. */
  --oc-scrollbar-thumb: color-mix(in srgb, var(--oc-muted, currentColor) 18%, transparent);
  --oc-scrollbar-thumb-hover: color-mix(in srgb, var(--oc-muted, currentColor) 36%, transparent);
  scrollbar-gutter: stable;
}
* {
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
}
:hover, [${GUEST_SCROLLING_ATTRIBUTE}] {
  scrollbar-color: var(--oc-scrollbar-thumb) transparent;
}
/* Chromium's standard scrollbar properties otherwise override its pseudo-elements. */
@supports selector(::-webkit-scrollbar) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-width: auto; scrollbar-color: auto; }
  ::-webkit-scrollbar { width: 6px; height: 6px; background: transparent; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background: transparent;
    border-radius: 999px;
    min-width: 24px;
    min-height: 24px;
  }
  :hover::-webkit-scrollbar-thumb, [${GUEST_SCROLLING_ATTRIBUTE}]::-webkit-scrollbar-thumb { background: var(--oc-scrollbar-thumb); }
  ::-webkit-scrollbar-thumb:hover { background: var(--oc-scrollbar-thumb-hover); }
  ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
}
@media (forced-colors: active) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-color: auto; }
  ::-webkit-scrollbar-thumb, ::-webkit-scrollbar-thumb:hover { background: CanvasText; }
}
`;
function installGuestScrollbarActivity(doc) {
  const root = doc.documentElement;
  if (root.hasAttribute("data-oc-scrollbar-activity"))
    return;
  root.setAttribute("data-oc-scrollbar-activity", "");
  const timers = /* @__PURE__ */ new WeakMap();
  doc.addEventListener("scroll", (event) => {
    const target = event.target === doc ? root : event.target;
    if (!(target instanceof Element))
      return;
    if (!target.hasAttribute("data-oc-scrolling"))
      target.setAttribute("data-oc-scrolling", "");
    const pending = timers.get(target);
    if (pending !== void 0)
      clearTimeout(pending);
    timers.set(target, setTimeout(() => {
      timers.delete(target);
      target.removeAttribute("data-oc-scrolling");
    }, 1e3));
  }, { capture: true, passive: true });
}
var GUEST_SCROLLBAR_SCRIPT = `(${installGuestScrollbarActivity.toString()})(document);`;

// node_modules/@openchamber/sdk/dist/manifest.js
var GUEST_PROVIDER_LOGO_BYTES_MAX = 1024 * 1024;
var TRACKER_URL_TOKENS = ["{id}", "{segment}", "{segments+}"];
var TRACKER_URL_TOKEN_SET = new Set(TRACKER_URL_TOKENS);

// node_modules/@openchamber/sdk/dist/session-events.js
var GUEST_SESSION_EVENT_TYPES = [
  "turn-finished",
  "turn-failed",
  "permission-asked",
  "question-asked",
  "turn-started",
  "session-created",
  "session-archived",
  "session-deleted"
];
var SESSION_EVENTS_IDLE_MS = 10 * 6e4;
var EVENT_TYPES = new Set(GUEST_SESSION_EVENT_TYPES);

// node_modules/@openchamber/sdk/dist/service-host.js
var SERVICE_HOST_PATH = "/service/call";
var OPENCHAMBER_HOST_CALLBACK_URL_ENV = "OPENCHAMBER_HOST_CALLBACK_URL";
var SERVICE_HOST_TIMEOUT_MS = 3e4;
var SERVICE_SCHEDULE_IDLE_MS = 10 * 6e4;
var MENTIONS_IDLE_MS = 10 * 6e4;
var ServiceHostError = class extends Error {
  code;
  status;
  constructor(message, code, status) {
    super(message);
    this.name = "ServiceHostError";
    this.code = code;
    this.status = status;
  }
};
var createServiceHost = ({ env }) => {
  const call = async (method, input) => {
    const base = env[OPENCHAMBER_HOST_CALLBACK_URL_ENV];
    const token = env.OPENCHAMBER_SERVICE_TOKEN;
    if (!base || !token)
      throw new ServiceHostError("This service was not started by OpenChamber.", "HOST_UNAVAILABLE", 0);
    let response;
    try {
      response = await fetch(`${base.replace(/\/+$/, "")}${SERVICE_HOST_PATH}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ method, input }),
        signal: AbortSignal.timeout(SERVICE_HOST_TIMEOUT_MS)
      });
    } catch {
      throw new ServiceHostError("OpenChamber did not answer.", "HOST_UNAVAILABLE", 0);
    }
    const body = await response.json().catch(() => null);
    if (response.ok && body?.result !== void 0)
      return body.result;
    throw new ServiceHostError(body?.error?.message ?? `OpenChamber answered HTTP ${response.status}.`, body?.error?.code ?? "HOST_UNAVAILABLE", response.status);
  };
  return {
    sessions: {
      start: (input) => call("sessions.start", input),
      send: (sessionId, prompt) => call("sessions.send", { sessionId, prompt }),
      retry: (sessionId) => call("sessions.retry", { sessionId }),
      status: (sessionId) => call("sessions.status", { sessionId }),
      lastReply: (sessionId) => call("sessions.lastReply", { sessionId }),
      stop: (sessionId) => call("sessions.stop", { sessionId }),
      answerPermission: (sessionId, requestId, answer) => call("sessions.answerPermission", { sessionId, requestId, ...answer }),
      answerForm: (sessionId, formId, values, message) => call("sessions.answerForm", { sessionId, formId, values, ...message === void 0 ? {} : { message } })
    },
    setInstructions: (directory, text) => call("instructions.set", { directory, text }),
    emit: (topic, data) => call("panels.emit", { topic, data }),
    readSettings: () => call("settings.read", {}).then(({ settings }) => settings),
    needsConfiguration: (message) => call("status.set", { needsConfiguration: message }),
    setMark: (target, mark) => call("marks.set", { target, mark })
  };
};

// node_modules/@openchamber/sdk/dist/contract.js
var GUEST_FILE_STAT_KINDS = ["file", "directory", "other", "missing"];
var GUEST_GENERATE_LATE_KEEP_MS = 60 * 6e4;
var HOST_REQUEST_ERROR_CODES = [
  "HOST_UNAVAILABLE",
  "HOST_TIMEOUT",
  "HOST_REJECTED",
  "DISCONNECTED",
  "DISABLED",
  "BAD_PATH",
  "NO_INTEGRATION",
  "NO_SERVICE",
  "SERVICE_FAILED",
  "REQUEST_FAILED",
  "RESPONSE_TOO_LARGE",
  "NO_SESSION",
  "SESSION_BUSY",
  "NOT_GRANTED",
  "NO_DIRECTORY",
  "NOT_FOUND",
  "FILE_TOO_LARGE",
  "DENIED",
  "NO_MODEL",
  "MODEL_FAILED",
  "UNSUPPORTED"
];
var SERVICE_STATUS_VALUES = ["stopped", "starting", "ready", "failed"];
var hostRequestErrorCodeSet = new Set(HOST_REQUEST_ERROR_CODES);
var serviceStatusSet = new Set(SERVICE_STATUS_VALUES);
var fileStatKindSet = new Set(GUEST_FILE_STAT_KINDS);

// node_modules/@openchamber/sdk/dist/service-providers.js
var BROWSER_CONTROL_ACTIONS = [
  "browser.open",
  "browser.snapshot",
  "browser.click",
  "browser.type",
  "browser.select",
  "browser.scroll",
  "browser.back",
  "browser.forward",
  "browser.inspect",
  "browser.capture",
  "browser.resize",
  "browser.close"
];
var BROWSER_PROVIDER_IDLE_MS = 10 * 6e4;
var CONTROL_ACTIONS = new Set(BROWSER_CONTROL_ACTIONS);
var SOURCE_CONTROL_PROVIDER_IDLE_MS = 10 * 6e4;
var NOTIFICATIONS_PROVIDER_IDLE_MS = 10 * 6e4;
var TRACKER_PROVIDER_IDLE_MS = 10 * 6e4;
var QUOTA_PROVIDER_IDLE_MS = 10 * 6e4;

// node_modules/@openchamber/sdk/dist/service-surface.js
var SURFACE_CONTROLLERS = ["none", "agent", "user"];
var CONTROLLERS = new Set(SURFACE_CONTROLLERS);

// src/service/emit.ts
var Emitter = class {
  constructor(env, rootResolver = (id) => id, revisionResolver = (_id, version) => version) {
    this.rootResolver = rootResolver;
    this.revisionResolver = revisionResolver;
    this.host = createServiceHost({
      env: {
        OPENCHAMBER_HOST_CALLBACK_URL: env.callbackUrl,
        OPENCHAMBER_SERVICE_TOKEN: env.token
      }
    });
  }
  rootResolver;
  revisionResolver;
  host;
  lastSent = /* @__PURE__ */ new Map();
  windowStart = Date.now();
  windowCount = 0;
  windowChars = 0;
  globalAllow(payload, now) {
    if (now - this.windowStart >= 1e3) {
      this.windowStart = now;
      this.windowCount = 0;
      this.windowChars = 0;
    }
    const chars = JSON.stringify(payload).length;
    if (this.windowCount >= 30 || this.windowChars + chars > 256e3) return false;
    this.windowCount += 1;
    this.windowChars += chars;
    return true;
  }
  hint(sessionId, aggregateVersion) {
    const rootId = this.rootResolver(sessionId);
    const now = Date.now();
    const last = this.lastSent.get(rootId) ?? 0;
    if (now - last < 1e3) return;
    const payload = { sessionId: rootId, aggregateVersion: this.revisionResolver(sessionId, aggregateVersion) };
    if (!this.globalAllow(payload, now)) return;
    this.lastSent.set(rootId, now);
    void this.host.emit("metrics.updated", payload).catch(() => {
    });
  }
};

// src/service/backfill.ts
var import_node_crypto4 = require("node:crypto");

// src/shared/tree.ts
var DEPTH_GUARD = 64;
function resolveRoot(selectedId, byId) {
  let current = selectedId;
  const visited = /* @__PURE__ */ new Set([current]);
  for (let depth = 0; depth < DEPTH_GUARD; depth += 1) {
    const node = byId.get(current);
    if (!node || !node.parentId) return { rootId: current, marker: node ? "none" : "orphan" };
    if (visited.has(node.parentId)) return { rootId: current, marker: "cycle" };
    visited.add(node.parentId);
    current = node.parentId;
  }
  return { rootId: current, marker: "cycle" };
}
function collectTree(selectedId, nodes, includeArchived) {
  const byId = new Map(nodes.filter((n) => includeArchived || !n.archived).map((n) => [n.id, n]));
  const { rootId, marker } = resolveRoot(selectedId, byId);
  const children = /* @__PURE__ */ new Map();
  for (const node of byId.values()) {
    if (!node.parentId || node.parentId === node.id) continue;
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
  const order = [];
  const seen = /* @__PURE__ */ new Set();
  const queue = [{ id: rootId, depth: 0, marker }];
  const members = [];
  while (queue.length > 0) {
    const item = queue.shift();
    if (seen.has(item.id) || item.depth > DEPTH_GUARD) continue;
    seen.add(item.id);
    const node = byId.get(item.id) ?? nodes.find((n) => n.id === item.id);
    if (!node) continue;
    members.push(node);
    order.push(node.id);
    const kids = children.get(item.id) ?? [];
    for (const child of kids) queue.push({ id: child.id, depth: item.depth + 1, marker: "none" });
  }
  return { rootId, marker, members, order };
}

// src/service/backfill.ts
var isCapError = (code) => code === "CAP_EXCEEDED" || code === "TRANSFER_CAP_EXCEEDED";
var failure = (code) => Object.assign(new Error(code), { code });
var Backfill = class {
  constructor(client, store, source, onChanged, onPermissionRequired = () => {
  }, dirtySessions = () => []) {
    this.client = client;
    this.store = store;
    this.source = source;
    this.onChanged = onChanged;
    this.onPermissionRequired = onPermissionRequired;
    this.dirtySessions = dirtySessions;
  }
  client;
  store;
  source;
  onChanged;
  onPermissionRequired;
  dirtySessions;
  cancelled = /* @__PURE__ */ new Set();
  leases = /* @__PURE__ */ new Map();
  activeRuns = /* @__PURE__ */ new Set();
  tokens = /* @__PURE__ */ new Map();
  lanes = /* @__PURE__ */ new Map();
  ancestorErrors = /* @__PURE__ */ new Map();
  PAGE_YIELD_MS = 100;
  get settings() {
    return this.store.getSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 50 });
  }
  touch(sessionId) {
    this.leases.set(sessionId, Date.now());
  }
  getJob(jobId) {
    return this.toJob(this.store.getJob(jobId));
  }
  findJobForSession(sessionId, scope) {
    const rows = this.store.getJobsForSession(sessionId, scope);
    const active = rows.find((row) => ["queued", "running", "paused"].includes(row.state));
    return this.toJob(active ?? rows[0] ?? null);
  }
  toJob(row) {
    if (!row) return null;
    return {
      jobId: row.job_id,
      sessionId: row.session_id,
      scope: row.scope,
      mode: row.mode,
      trigger: row.trigger ?? "manual",
      state: row.state,
      currentSession: row.current_session ?? null,
      pagesCommitted: Number(row.pages_committed ?? 0),
      sessionsTotal: Number(row.sessions_total ?? 0),
      sessionsCompleted: Number(row.sessions_completed ?? 0),
      errorClass: normalizeErrorClass(row.error_class),
      startedAt: Number(row.started_at ?? 0),
      finishedAt: row.finished_at ?? null,
      updatedAt: Number(row.updated_at ?? 0)
    };
  }
  fromRow(row) {
    const dto = this.toJob(row);
    return { ...dto };
  }
  save(job) {
    this.store.saveJob(job);
  }
  currentJob(jobId) {
    const row = this.store.getJob(jobId);
    return row ? this.fromRow(row) : null;
  }
  laneKey(sessionId, scope) {
    return `${this.source.sourceId}|${sessionId}|${scope}`;
  }
  /** Serialize all work for one source/session/scope lane. */
  queueRun(jobId, job) {
    const key = this.laneKey(job.sessionId, job.scope);
    const prior = this.lanes.get(key) ?? Promise.resolve();
    const task = prior.catch(() => {
    }).then(() => this.run(jobId));
    this.lanes.set(key, task);
    void task.finally(() => {
      if (this.lanes.get(key) === task) this.lanes.delete(key);
    });
  }
  token(jobId) {
    const value = {};
    this.tokens.set(jobId, value);
    return value;
  }
  valid(jobId, token, generation) {
    return this.tokens.get(jobId) === token && !this.cancelled.has(jobId) && this.source.isValid(generation) && !this.source.readBlocked;
  }
  /** False only for an owner-owned cancel/supersede; generation/read failures throw. */
  assertLive(jobId, token, generation) {
    if (this.tokens.get(jobId) !== token || this.cancelled.has(jobId)) return false;
    if (!this.source.isValid(generation)) throw failure("STALE_BATCH");
    if (this.source.readBlocked) throw failure("PERMISSION_REQUIRED");
    return true;
  }
  /** Every write goes through this guard: an invalidated runner writes nothing. */
  saveIfLive(jobId, token, generation, patch) {
    if (!this.valid(jobId, token, generation)) return false;
    return this.saveOwned(jobId, token, patch);
  }
  /** Persist progress immediately after a successful page (cancel-safe). */
  recordPage(jobId, token) {
    const current = this.currentJob(jobId);
    if (current) this.saveOwned(jobId, token, { pagesCommitted: current.pagesCommitted + 1, updatedAt: Date.now() });
  }
  /** Terminal/failure persistence after a source error: still token/cancel guarded. */
  saveOwned(jobId, token, patch) {
    if (this.tokens.get(jobId) !== token || this.cancelled.has(jobId)) return false;
    const current = this.currentJob(jobId);
    if (!current) return false;
    this.save({ ...current, ...patch });
    return true;
  }
  nonceChainId(jobId) {
    return `recent-attempt:${jobId}`;
  }
  /** Durable attempt nonce, independent of the JobDTO timestamps. */
  storedAttemptNonce(sessionId, jobId) {
    const entry = this.store.getChain(sessionId, this.nonceChainId(jobId));
    if (entry) {
      try {
        const value = JSON.parse(entry.filtersJson ?? "{}");
        if (typeof value.nonce === "string" && value.nonce) return value.nonce;
      } catch {
      }
    }
    const chain = this.store.getChain(sessionId, "messages:recent");
    if (chain) {
      try {
        const owner = String(JSON.parse(chain.filtersJson ?? "{}").recentOwner ?? "");
        const prefix = `${jobId}:`;
        if (owner.startsWith(prefix)) return owner.slice(prefix.length);
      } catch {
      }
    }
    return null;
  }
  rotateAttemptNonce(sessionId, jobId) {
    const nonce = (0, import_node_crypto4.randomUUID)();
    this.store.saveChain({
      sessionId,
      chainId: this.nonceChainId(jobId),
      cursor: null,
      filtersJson: JSON.stringify({ nonce }),
      complete: true,
      updatedAt: Date.now()
    });
    return nonce;
  }
  ensureAttemptNonce(sessionId, jobId) {
    return this.storedAttemptNonce(sessionId, jobId) ?? this.rotateAttemptNonce(sessionId, jobId);
  }
  /** Durable owner token: a job/attempt only reuses chains it wrote itself. */
  recentOwner(jobId, nonce) {
    return `${jobId}:${nonce}`;
  }
  modeChainComplete(id, mode, owner) {
    const chain = this.store.getChain(id, mode === "recent" ? "messages:recent" : "messages:full");
    if (!chain || chain.cursor !== null || Number(chain.complete) !== 1) return false;
    if (mode === "full") return this.store.sessionSnapshot(id)?.historyState === "complete";
    let filters = {};
    try {
      filters = JSON.parse(chain.filtersJson ?? "{}");
    } catch {
    }
    if (filters.recentOnePage !== true || filters.sourceGeneration !== this.source.capture()) return false;
    return owner === void 0 || filters.recentOwner === owner;
  }
  /** Reconstruct finished members from mode-specific chains, never replaying a persisted count. */
  completedMembers(members, mode, owner) {
    return members.filter((id) => this.modeChainComplete(id, mode, owner)).length;
  }
  /** One pause checkpoint across all members: reopen the chain and force partial history. */
  reopenFullMember(id) {
    const chain = this.store.getChain(id, "messages:full");
    if (chain) this.store.saveChain({
      sessionId: id,
      chainId: "messages:full",
      cursor: chain.cursor,
      filtersJson: chain.filtersJson ?? "{}",
      complete: false,
      updatedAt: Date.now()
    });
    this.store.setSessionHistoryState(this.source.sourceId, id, false);
  }
  start(sessionId, scope, mode, trigger = "manual") {
    let existing = this.store.findActiveJob(sessionId, scope);
    if (existing) {
      const job2 = this.fromRow(existing);
      if (mode === "full" && job2.mode === "recent") {
        this.supersedeRecent(sessionId, scope);
        existing = null;
      } else {
        if (mode === "recent" && job2.mode === "full") return { jobId: job2.jobId, resumed: true };
        if (job2.state === "paused") {
          this.tokens.delete(job2.jobId);
          this.cancelled.delete(job2.jobId);
          if (job2.errorClass === "SUPERSEDED_BY_FULL") this.rotateAttemptNonce(job2.sessionId, job2.jobId);
          this.save({ ...job2, state: "queued", errorClass: null, updatedAt: Date.now() });
          this.queueRun(job2.jobId, this.currentJob(job2.jobId) ?? job2);
          return { jobId: job2.jobId, resumed: true };
        }
        const laneKey = this.laneKey(job2.sessionId, job2.scope);
        if (this.lanes.has(laneKey) || this.activeRuns.has(job2.jobId)) {
          return { jobId: job2.jobId, resumed: true };
        }
        return { jobId: job2.jobId, resumed: true };
      }
    }
    if (mode === "recent") {
      const completed = this.completedRecent(sessionId);
      if (completed && trigger === "panel-open") {
        return { jobId: completed.jobId, resumed: true };
      }
      this.store.deleteChain(sessionId, "messages:recent");
    }
    const job = {
      jobId: (0, import_node_crypto4.randomUUID)(),
      sessionId,
      scope,
      mode,
      trigger,
      state: "queued",
      currentSession: null,
      pagesCommitted: 0,
      sessionsTotal: 0,
      sessionsCompleted: 0,
      errorClass: null,
      startedAt: 0,
      finishedAt: null,
      updatedAt: Date.now()
    };
    this.save(job);
    this.queueRun(job.jobId, job);
    return { jobId: job.jobId, resumed: false };
  }
  /** Full supersedes in-flight recent: invalidate token, pause, then queue behind the lane. */
  supersedeRecent(sessionId, scope) {
    const row = this.store.findActiveJob(sessionId, scope);
    if (!row || row.mode !== "recent") return;
    const job = this.fromRow(row);
    this.tokens.delete(job.jobId);
    this.cancelled.add(job.jobId);
    this.store.deleteChain(sessionId, "messages:recent");
    this.save({ ...job, state: "paused", errorClass: "SUPERSEDED_BY_FULL", updatedAt: Date.now() });
  }
  cancel(sessionId, scope) {
    const row = this.store.findActiveJob(sessionId, scope);
    if (!row || !["queued", "running"].includes(row.state)) return false;
    this.cancelled.add(row.job_id);
    this.tokens.delete(row.job_id);
    const job = this.fromRow(row);
    this.save({ ...job, state: "paused", updatedAt: Date.now() });
    return true;
  }
  cancelAll() {
    const rows = this.store.activeJobs();
    for (const row of rows) {
      this.cancelled.add(row.job_id);
      this.tokens.delete(row.job_id);
    }
    return rows.length;
  }
  resumeOnStartup() {
    for (const row of this.store.activeJobs()) {
      const job = this.fromRow(row);
      this.save({ ...job, state: "queued" });
      this.queueRun(job.jobId, this.currentJob(job.jobId) ?? job);
    }
  }
  completedRecent(sessionId) {
    const job = this.store.findJob(sessionId, "own", "recent");
    if (!job || job.state !== "completed") return null;
    const chain = this.store.getChain(sessionId, "messages:recent");
    if (!chain || chain.cursor !== null || Number(chain.complete) !== 1) return null;
    let filters = {};
    try {
      filters = JSON.parse(chain.filters_json ?? chain.filtersJson ?? "{}");
    } catch {
    }
    if (filters.recentOnePage !== true || filters.sourceGeneration !== this.source.capture()) return null;
    const nonce = this.storedAttemptNonce(sessionId, job.job_id);
    if (!nonce || filters.recentOwner !== this.recentOwner(job.job_id, nonce)) return null;
    return { jobId: job.job_id };
  }
  async run(jobId) {
    if (this.activeRuns.has(jobId)) return;
    const initialRow = this.store.getJob(jobId);
    if (!initialRow) return;
    const job = this.fromRow(initialRow);
    if (job.state === "completed" || this.cancelled.has(jobId)) return;
    this.activeRuns.add(jobId);
    const token = this.token(jobId);
    const generation = this.source.capture();
    this.ancestorErrors.delete(jobId);
    const startedAt2 = job.startedAt || Date.now();
    this.save({ ...job, state: "running", startedAt: startedAt2, updatedAt: Date.now() });
    const owner = job.mode === "recent" ? this.recentOwner(jobId, this.ensureAttemptNonce(job.sessionId, jobId)) : void 0;
    try {
      const scope = job.scope;
      let nodes = await this.discover(job.sessionId, generation, token, jobId, scope);
      if (!this.assertLive(jobId, token, generation)) return;
      let members = this.resolveMembers(job.sessionId, scope, nodes);
      let completed = this.completedMembers(members, job.mode, owner);
      if (!this.saveIfLive(jobId, token, generation, {
        sessionsTotal: members.length,
        sessionsCompleted: completed,
        updatedAt: Date.now()
      })) return;
      for (const sessionId of members) {
        if (!this.assertLive(jobId, token, generation)) return;
        if (!this.saveIfLive(jobId, token, generation, {
          currentSession: sessionId,
          sessionsCompleted: completed,
          updatedAt: Date.now()
        })) return;
        const skipMember = job.mode === "recent" && this.modeChainComplete(sessionId, "recent", owner);
        if (!skipMember) {
          if (job.mode === "recent") {
            this.store.deleteChain(sessionId, "messages:recent");
            await this.backfillRecent(sessionId, generation, token, jobId, job.trigger, owner);
          } else await this.backfillFull(sessionId, generation, token, jobId);
        }
        completed = this.completedMembers(members, job.mode, owner);
        if (!this.assertLive(jobId, token, generation)) return;
        this.saveOwned(jobId, token, { sessionsCompleted: completed, updatedAt: Date.now() });
      }
      let descendantsChanged = false;
      if (scope === "tree") {
        const latest = await this.discover(job.sessionId, generation, token, jobId, scope);
        if (!this.assertLive(jobId, token, generation)) return;
        const beforeIds = new Set(nodes.map((n) => n.id));
        const afterIds = new Set(latest.map((n) => n.id));
        const beforeParents = new Map(nodes.map((n) => [n.id, n.parentId ?? null]));
        const afterParents = new Map(latest.map((n) => [n.id, n.parentId ?? null]));
        descendantsChanged = beforeIds.size !== afterIds.size || [...afterIds].some((id) => !beforeIds.has(id)) || [...afterIds].some((id) => beforeParents.get(id) !== afterParents.get(id));
        for (const id of [...afterIds].filter((id2) => !beforeIds.has(id2))) {
          if (!this.assertLive(jobId, token, generation)) return;
          if (!this.saveIfLive(jobId, token, generation, {
            currentSession: id,
            sessionsCompleted: completed,
            updatedAt: Date.now()
          })) return;
          if (!(job.mode === "recent" && this.modeChainComplete(id, "recent", owner))) {
            if (job.mode === "recent") {
              this.store.deleteChain(id, "messages:recent");
              await this.backfillRecent(id, generation, token, jobId, job.trigger, owner);
            } else await this.backfillFull(id, generation, token, jobId);
          }
        }
        members = this.resolveMembers(job.sessionId, scope, latest);
        nodes = latest;
        completed = this.completedMembers(members, job.mode, owner);
        if (!this.assertLive(jobId, token, generation)) return;
        if (!this.saveIfLive(jobId, token, generation, {
          sessionsTotal: members.length,
          sessionsCompleted: completed,
          updatedAt: Date.now()
        })) return;
      }
      await new Promise((resolve) => setTimeout(resolve, this.PAGE_YIELD_MS));
      if (!this.assertLive(jobId, token, generation)) return;
      const ancestorError = this.ancestorErrors.get(jobId) ?? null;
      const dirty = this.dirtySessions().length > 0;
      let complete = members.length > 0 && !descendantsChanged && !ancestorError;
      if (job.mode === "full") {
        if (dirty) complete = false;
        if (complete) complete = members.every((id) => this.modeChainComplete(id, "full"));
      } else if (complete) {
        complete = members.every((id) => this.modeChainComplete(id, "recent"));
      }
      if (!complete && job.mode === "full") {
        for (const id of members) this.reopenFullMember(id);
      }
      completed = this.completedMembers(members, job.mode, owner);
      this.saveOwned(jobId, token, {
        state: complete ? "completed" : "paused",
        sessionsCompleted: completed,
        errorClass: ancestorError,
        finishedAt: complete ? Date.now() : null,
        updatedAt: Date.now()
      });
    } catch (error) {
      if (this.tokens.get(jobId) !== token || this.cancelled.has(jobId)) return;
      const code = normalizeErrorClass(error?.code ?? "BACKFILL_FAILED");
      if (code === "PERMISSION_REQUIRED" && this.source.isValid(generation)) {
        this.source.blockReads();
        this.onPermissionRequired();
      }
      this.saveOwned(jobId, token, {
        state: "failed",
        errorClass: code,
        finishedAt: Date.now(),
        updatedAt: Date.now()
      });
    } finally {
      this.activeRuns.delete(jobId);
      if (this.tokens.get(jobId) === token) this.tokens.delete(jobId);
    }
  }
  /** One successful newest page only; monotonic cap ladder, no cursor follow. */
  async backfillRecent(sessionId, generation, token, jobId, trigger, owner) {
    const configured = Math.max(1, Math.min(100, this.settings.backfillLimit));
    const initial = trigger === "panel-open" ? Math.min(configured, 50) : configured;
    const ladder = [...new Set([initial, 50, 10, 1].filter((n) => n <= initial))].sort((a, b) => b - a);
    for (const limit of ladder) {
      if (!this.assertLive(jobId, token, generation)) return 0;
      try {
        const route = `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=${limit}`;
        const page = decodeMessagePage(await this.client.get(route));
        if (!this.assertLive(jobId, token, generation)) return 0;
        const rows = page.data;
        if (!this.commitRows(sessionId, rows, generation)) throw failure("STALE_BATCH");
        this.recordPage(jobId, token);
        const headIds = rows.slice(0, 3).map((row) => this.rowId(row));
        this.store.saveChain({
          sessionId,
          chainId: "messages:recent",
          cursor: null,
          complete: true,
          filtersJson: JSON.stringify({
            recentOnePage: true,
            sourceGeneration: this.source.capture(),
            recentOwner: owner,
            order: "desc",
            limit,
            headIds
          }),
          updatedAt: Date.now()
        });
        this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
        this.onChanged(sessionId);
        return 1;
      } catch (error) {
        if (!this.valid(jobId, token, generation)) return 0;
        const code = normalizeErrorClass(error?.code) ?? "BACKFILL_FAILED";
        if (isCapError(code) && limit > 1) continue;
        if (isCapError(code)) {
          if (!this.assertLive(jobId, token, generation)) return 0;
          this.store.deleteChain(sessionId, "messages:recent");
          this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
          throw failure("CAP_EXCEEDED");
        }
        if (code === "PERMISSION_REQUIRED") {
          this.source.blockReads();
          this.onPermissionRequired();
        }
        throw failure(code);
      }
    }
    throw failure("CAP_EXCEEDED");
  }
  /** Full walk; at limit 1 the last valid cursor is retained for manual retry. */
  async backfillFull(sessionId, generation, token, jobId) {
    const initial = Math.max(1, Math.min(100, this.settings.backfillLimit));
    const ladder = [...new Set([initial, 50, 10, 1].filter((n) => n <= initial))].sort((a, b) => b - a);
    let level = 0;
    let limit = ladder[0];
    let chain = this.store.getChain(sessionId, "messages:full");
    const chainWasComplete = !!chain && Number(chain.complete) === 1;
    const tailOnly = !!chain && chain.cursor === null && this.chainFilters(chain).walkExhausted === true;
    let pages = 0;
    let firstIds = [];
    try {
      firstIds = chain?.filtersJson ? JSON.parse(chain.filtersJson).headIds ?? [] : [];
    } catch {
    }
    let headCaptured = firstIds.length > 0;
    const seenCursors = /* @__PURE__ */ new Set();
    if (chain?.cursor) seenCursors.add(chain.cursor);
    let producingFilters = chain?.filtersJson ?? JSON.stringify({ order: "desc", direction: "next", limit, parentID: null, type: null, headIds: firstIds });
    if (!chainWasComplete && !tailOnly) for (; ; ) {
      if (!this.assertLive(jobId, token, generation)) return pages;
      const route = chain?.cursor ? `/api/session/${encodeURIComponent(sessionId)}/message?cursor=${encodeURIComponent(chain.cursor)}&limit=${limit}` : `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=${limit}`;
      try {
        const page = decodeMessagePage(await this.client.get(route));
        if (!this.assertLive(jobId, token, generation)) return pages;
        const rows = page.data;
        if (!this.commitRows(sessionId, rows, generation)) throw failure("STALE_BATCH");
        if (!headCaptured) {
          firstIds = rows.slice(0, 3).map((row) => this.rowId(row));
          headCaptured = true;
        }
        pages += 1;
        if (!this.assertLive(jobId, token, generation)) return pages;
        this.recordPage(jobId, token);
        this.onChanged(sessionId);
        const next = page.cursor.next ?? null;
        const nextChain = {
          sessionId,
          chainId: "messages:full",
          cursor: next,
          filtersJson: JSON.stringify({
            order: chain?.cursor ? null : "desc",
            direction: "next",
            limit,
            parentID: null,
            type: null,
            headIds: firstIds
          }),
          complete: false,
          updatedAt: Date.now()
        };
        this.store.saveChain(nextChain);
        chain = nextChain;
        producingFilters = nextChain.filtersJson;
        if (!next) break;
        if (seenCursors.has(next)) {
          if (!this.assertLive(jobId, token, generation)) return pages;
          this.store.saveChain({ ...nextChain, cursor: null, complete: false, updatedAt: Date.now() });
          this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
          throw failure("CURSOR_CYCLE");
        }
        seenCursors.add(next);
        await new Promise((resolve) => setTimeout(resolve, this.PAGE_YIELD_MS));
      } catch (error) {
        if (!this.valid(jobId, token, generation)) return pages;
        const code = normalizeErrorClass(error?.code) ?? "BACKFILL_FAILED";
        if (code === "PERMISSION_REQUIRED") {
          this.source.blockReads();
          this.onPermissionRequired();
        }
        if (isCapError(code)) {
          if (!this.assertLive(jobId, token, generation)) return pages;
          if (!this.source.isValid(generation)) throw failure("STALE_BATCH");
          level += 1;
          if (level >= ladder.length) {
            if (!this.assertLive(jobId, token, generation)) return pages;
            if (chain) this.store.saveChain({
              sessionId,
              chainId: "messages:full",
              cursor: chain.cursor,
              complete: false,
              filtersJson: JSON.stringify({
                ...JSON.parse(producingFilters),
                ...this.chainFilters(chain),
                capExceededAtLimit: limit,
                sourceGeneration: this.source.capture()
              }),
              updatedAt: Date.now()
            });
            this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
            throw failure("CAP_EXCEEDED");
          }
          limit = ladder[level];
          if (!this.assertLive(jobId, token, generation)) return pages;
          if (chain) this.store.saveChain({
            sessionId,
            chainId: "messages:full",
            cursor: chain.cursor,
            complete: false,
            filtersJson: JSON.stringify({
              ...JSON.parse(producingFilters),
              ...this.chainFilters(chain),
              retryLimit: limit,
              sourceGeneration: this.source.capture()
            }),
            updatedAt: Date.now()
          });
          continue;
        }
        throw failure(code);
      }
    }
    if (!this.assertLive(jobId, token, generation)) return pages;
    const tailGeneration = this.source.capture();
    let tailLevel = 0;
    for (; ; ) {
      const tailLimit = ladder[tailLevel];
      try {
        const tail = decodeMessagePage(await this.client.get(
          `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=${tailLimit}`
        ));
        if (!this.assertLive(jobId, token, generation)) return pages;
        if (!this.source.isValid(tailGeneration)) throw failure("STALE_BATCH");
        const tailIds = tail.data.slice(0, 3).map((row) => this.rowId(row));
        const stable = tailIds.length === firstIds.length && tailIds.every((id, i) => id === firstIds[i]);
        if (chain) {
          const filters = { ...this.chainFilters(chain), tailLimit };
          if (stable) filters.walkExhausted = true;
          else delete filters.walkExhausted;
          this.store.saveChain({
            sessionId,
            chainId: "messages:full",
            cursor: chain.cursor,
            filtersJson: JSON.stringify(filters),
            complete: stable,
            updatedAt: Date.now()
          });
        }
        this.store.setSessionHistoryState(this.source.sourceId, sessionId, stable);
        break;
      } catch (error) {
        if (!this.valid(jobId, token, generation)) return pages;
        const code = normalizeErrorClass(error?.code) ?? "BACKFILL_FAILED";
        if (code === "PERMISSION_REQUIRED") {
          this.source.blockReads();
          this.onPermissionRequired();
        }
        if (!isCapError(code)) throw failure(code);
        if (!this.assertLive(jobId, token, generation)) return pages;
        if (tailLevel < ladder.length - 1) {
          tailLevel += 1;
          continue;
        }
        if (chain) this.store.saveChain({
          sessionId,
          chainId: "messages:full",
          cursor: chain.cursor,
          filtersJson: JSON.stringify({
            ...this.chainFilters(chain),
            walkExhausted: true,
            tailCapExceededAtLimit: 1,
            sourceGeneration: this.source.capture()
          }),
          complete: false,
          updatedAt: Date.now()
        });
        this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
        throw failure(code);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, this.PAGE_YIELD_MS));
    return pages;
  }
  chainFilters(chain) {
    try {
      return JSON.parse(chain.filtersJson ?? "{}");
    } catch {
      return {};
    }
  }
  rowId(row) {
    const value = row;
    return typeof value?.id === "string" ? value.id : typeof value?.info?.id === "string" ? value.info.id : "";
  }
  commitRows(sessionId, rows, generation) {
    const extracted = [];
    const activityTimes = [];
    const extras = { users: [], compactions: [], retries: [] };
    for (const value of rows) {
      const message = normalizeMessage(value);
      if (!message) continue;
      if ((message.role === "user" || message.role === "assistant") && message.timing.created !== null) {
        activityTimes.push(message.timing.created);
      }
      const messageExtras = extractMessageExtras(message, sessionId);
      if (messageExtras.users) extras.users.push(...messageExtras.users);
      if (messageExtras.compactions) extras.compactions.push(...messageExtras.compactions);
      if (messageExtras.retries) extras.retries.push(...messageExtras.retries);
      const step = extractStep(message, sessionId);
      if (!step) continue;
      extracted.push({ step, tools: extractTools(message, sessionId), activity: message.timing.created });
    }
    return this.store.commitBackfillPage(
      this.source.sourceId,
      extracted.map((row) => ({ step: row.step, tools: row.tools })),
      sessionId,
      generation,
      () => this.source.capture(),
      activityTimes,
      extras
    );
  }
  resolveMembers(sessionId, scope, nodes) {
    if (scope === "own") return [sessionId];
    const order = collectTree(sessionId, nodes, this.settings.includeArchived).order;
    return order.length > 0 ? order : [sessionId];
  }
  async discover(sessionId, generation, token, jobId, scope) {
    if (this.source.readBlocked) throw failure("PERMISSION_REQUIRED");
    const nodes = /* @__PURE__ */ new Map();
    const add = (value) => {
      const info = normalizeSession(value);
      if (!info) return null;
      const snapshot = sessionSnapshot(info);
      const prior = this.store.sessionSnapshot(info.id);
      if (snapshot && prior) {
        snapshot.activityAt = prior.activityAt;
        snapshot.indexedCount = prior.indexedCount;
        snapshot.historyState = prior.historyState;
        snapshot.costUsd = prior.costUsd;
        snapshot.input = prior.input;
        snapshot.output = prior.output;
        snapshot.reasoning = prior.reasoning;
        snapshot.cacheRead = prior.cacheRead;
        snapshot.cacheWrite = prior.cacheWrite;
        snapshot.observedAt = prior.observedAt;
      }
      let inheritedDeleted = false;
      let ancestor = info.parentId;
      const seenAncestors = /* @__PURE__ */ new Set();
      while (ancestor && !seenAncestors.has(ancestor) && seenAncestors.size < 64) {
        seenAncestors.add(ancestor);
        const persisted = this.store.sessionSnapshot(ancestor);
        const knownNode = nodes.get(ancestor);
        if (persisted?.deleted || knownNode?.deleted) {
          inheritedDeleted = true;
          break;
        }
        ancestor = persisted?.parentId ?? knownNode?.parentId ?? null;
      }
      const willBeDeleted = prior?.deleted || inheritedDeleted ? 1 : 0;
      const membershipChanged = !prior || prior.parentId !== info.parentId || prior.archived !== (info.archived ? 1 : 0) || prior.deleted !== willBeDeleted;
      if (snapshot) {
        snapshot.deleted = willBeDeleted;
        if (!this.valid(jobId, token, generation)) return null;
        if (!this.store.commitDiscoveryMembership(
          this.source.sourceId,
          snapshot,
          generation,
          generation,
          membershipChanged,
          () => this.source.capture()
        )) throw failure("STALE_BATCH");
      }
      const node = { id: info.id, parentId: info.parentId, archived: !!info.archived, deleted: !!willBeDeleted };
      nodes.set(node.id, node);
      return node;
    };
    let current = sessionId;
    let highestId = sessionId;
    let ancestorFailure = null;
    for (let depth = 0; depth < 64; depth += 1) {
      if (!this.assertLive(jobId, token, generation)) return [...nodes.values()];
      const captured = this.source.capture();
      let value;
      try {
        value = decodeSessionDetail(await this.client.get(`/api/session/${encodeURIComponent(current)}`), current);
      } catch (error) {
        const code = normalizeErrorClass(error?.code) ?? "BACKFILL_FAILED";
        if (current === sessionId) throw failure(code);
        if (code !== "NOT_FOUND") throw failure(code);
        ancestorFailure = "PARENT_UNAVAILABLE";
        break;
      }
      if (!this.source.isValid(captured)) throw failure("STALE_BATCH");
      const node = add(value);
      if (current !== sessionId && node && node.parentId && nodes.has(node.parentId)) {
        ancestorFailure = "PARENT_CYCLE";
        break;
      }
      if (!node?.parentId) break;
      if (depth === 63) {
        ancestorFailure = "DEPTH_LIMIT";
        break;
      }
      highestId = node.parentId;
      current = node.parentId;
    }
    if (ancestorFailure && scope === "tree") {
      this.ancestorErrors.set(jobId, ancestorFailure);
      this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
    }
    if (scope === "own") return [...nodes.values()];
    const queue = [{ id: highestId, depth: 0 }];
    const queued = new Set(queue.map((entry) => entry.id));
    let queueIndex = 0;
    while (queueIndex < queue.length) {
      if (!this.assertLive(jobId, token, generation)) return [...nodes.values()];
      const entry = queue[queueIndex++];
      const parent = entry.id;
      if (entry.depth >= 64) {
        this.ancestorErrors.set(jobId, "DEPTH_LIMIT");
        this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
        break;
      }
      let cursor = null;
      const seenCursors = /* @__PURE__ */ new Set();
      for (; ; ) {
        const route = cursor ? `/api/session?parentID=${encodeURIComponent(parent)}&cursor=${encodeURIComponent(cursor)}&limit=100` : `/api/session?parentID=${encodeURIComponent(parent)}&order=desc&limit=100`;
        const captured = this.source.capture();
        const response = decodeSessionPage(await this.client.get(route));
        if (!this.assertLive(jobId, token, generation)) return [...nodes.values()];
        if (!this.source.isValid(captured)) throw failure("STALE_BATCH");
        for (const childValue of response.items) {
          const child = add(childValue);
          if (child && !queued.has(child.id)) {
            queued.add(child.id);
            queue.push({ id: child.id, depth: entry.depth + 1 });
          }
        }
        cursor = response.nextCursor;
        if (!cursor) break;
        if (seenCursors.has(cursor)) {
          this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
          throw failure("CURSOR_CYCLE");
        }
        seenCursors.add(cursor);
      }
    }
    return [...nodes.values()];
  }
};

// src/shared/coverage.ts
function coverage(known, total, historyComplete = true) {
  return { known, total, complete: known === total && historyComplete };
}
function measure(value, known, total, historyComplete = true) {
  return { value, coverage: coverage(known, total, historyComplete) };
}

// src/shared/metrics.ts
var num = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
function stepTokens(tokens) {
  const { input, output, reasoning, cacheRead, cacheWrite } = tokens;
  const prompt = num(input) && num(cacheRead) && num(cacheWrite) ? input + cacheRead + cacheWrite : null;
  const generated = num(output) && num(reasoning) ? output + reasoning : null;
  const total = prompt !== null && generated !== null ? prompt + generated : null;
  const cacheHitRate = prompt !== null && prompt > 0 && num(cacheRead) ? cacheRead / prompt : null;
  return { promptTokens: prompt, generatedTokens: generated, totalTokens: total, cacheHitRate };
}
function stepTiming(t) {
  let invalidCount = 0;
  const bad = () => {
    invalidCount += 1;
  };
  const { created: C, firstToken: F, streamed: S, completed: E } = t;
  if (!num(C)) {
    bad();
    return { wallMs: null, ttftMs: null, streamMs: null, afterStreamMs: null, invalidCount };
  }
  const wall = num(E) && E >= C ? E - C : null;
  if (num(E) && E < C) bad();
  const ttft = num(F) && F >= C && (!num(E) || F <= E) ? F - C : null;
  if (num(F) && (F < C || num(E) && F > E)) bad();
  const stream = num(F) && num(S) && S >= F && (!num(E) || S <= E) ? S - F : null;
  if (num(F) && num(S) && (S < F || num(E) && S > E)) bad();
  const after = num(S) && num(E) && E >= S ? E - S : null;
  if (num(S) && num(E) && E < S) bad();
  return { wallMs: wall, ttftMs: ttft, streamMs: stream, afterStreamMs: after, invalidCount };
}
function stepRates(tokens, timing) {
  const timingView = stepTiming(timing);
  const stream = timingView.streamMs;
  const makeRate = (value) => {
    if (value === null || stream === null || stream <= 0) return null;
    const rate = value / (stream / 1e3);
    if (!Number.isFinite(rate) || rate > 5e3) return null;
    return rate;
  };
  const generated = num(tokens.output) && num(tokens.reasoning) ? tokens.output + tokens.reasoning : null;
  let dataQualityCount = timingView.invalidCount;
  if (stream !== null && stream > 0) {
    if (generated !== null && generated / (stream / 1e3) > 5e3) dataQualityCount += 1;
    if (num(tokens.output) && tokens.output / (stream / 1e3) > 5e3) dataQualityCount += 1;
  }
  return {
    wallMs: timingView.wallMs,
    ttftMs: timingView.ttftMs,
    streamMs: stream,
    afterStreamMs: timingView.afterStreamMs,
    generatedTps: makeRate(generated),
    visibleTps: makeRate(num(tokens.output) ? tokens.output : null),
    dataQualityCount
  };
}
function aggregateSteps(rows, historyComplete = true) {
  let inputSum = 0, outputSum = 0, reasoningSum = 0, readSum = 0, writeSum = 0;
  let fullInputSum = 0, fullOutputSum = 0, fullReasoningSum = 0, fullReadSum = 0, fullWriteSum = 0;
  let tokensKnown = 0;
  let inputKnown = 0, outputKnown = 0, reasoningKnown = 0, readKnown = 0, writeKnown = 0;
  let cacheKnown = 0, cacheDenominator = 0, cacheReadSum = 0;
  let ttftSum = 0, ttftCount = 0;
  let streamSum = 0, streamCount = 0;
  let generatedStreamSum = 0, generatedTokenSum = 0, generatedCount = 0;
  let generatedTokenTotal = 0, generatedTokenKnown = 0;
  let visibleStreamSum = 0, visibleTokenSum = 0, visibleCount = 0;
  let afterSum = 0, afterCount = 0;
  let dataQualityCount = 0;
  for (const row of rows) {
    const t = row.tokens;
    if (num(t.input)) {
      inputSum += t.input;
      inputKnown += 1;
    }
    if (num(t.output)) {
      outputSum += t.output;
      outputKnown += 1;
    }
    if (num(t.reasoning)) {
      reasoningSum += t.reasoning;
      reasoningKnown += 1;
    }
    if (num(t.cacheRead)) {
      readSum += t.cacheRead;
      readKnown += 1;
    }
    if (num(t.cacheWrite)) {
      writeSum += t.cacheWrite;
      writeKnown += 1;
    }
    if (num(t.input) && num(t.output) && num(t.reasoning) && num(t.cacheRead) && num(t.cacheWrite)) {
      fullInputSum += t.input;
      fullOutputSum += t.output;
      fullReasoningSum += t.reasoning;
      fullReadSum += t.cacheRead;
      fullWriteSum += t.cacheWrite;
      tokensKnown += 1;
    }
    if (num(t.input) && num(t.cacheRead) && num(t.cacheWrite) && t.input + t.cacheRead + t.cacheWrite > 0) {
      cacheDenominator += t.input + t.cacheRead + t.cacheWrite;
      cacheReadSum += t.cacheRead;
      cacheKnown += 1;
    }
    const timing = stepTiming(row.timing);
    dataQualityCount += timing.invalidCount;
    if (timing.ttftMs !== null) {
      ttftSum += timing.ttftMs;
      ttftCount += 1;
    }
    if (timing.streamMs !== null) {
      streamSum += timing.streamMs;
      streamCount += 1;
    }
    if (timing.afterStreamMs !== null) {
      afterSum += timing.afterStreamMs;
      afterCount += 1;
    }
    if (num(t.output) && num(t.reasoning)) {
      generatedTokenTotal += t.output + t.reasoning;
      generatedTokenKnown += 1;
    }
    if (timing.streamMs !== null && timing.streamMs > 0) {
      const rates = stepRates(t, row.timing);
      dataQualityCount += Math.max(0, rates.dataQualityCount - timing.invalidCount);
      if (rates.generatedTps !== null) {
        generatedStreamSum += timing.streamMs;
        generatedTokenSum += (t.output ?? 0) + (t.reasoning ?? 0);
        generatedCount += 1;
      }
      if (rates.visibleTps !== null) {
        visibleStreamSum += timing.streamMs;
        visibleTokenSum += t.output ?? 0;
        visibleCount += 1;
      }
    }
  }
  const total = rows.length;
  const prompt = tokensKnown ? fullInputSum + fullReadSum + fullWriteSum : null;
  const generated = tokensKnown ? fullOutputSum + fullReasoningSum : null;
  const generatedTpsValue = generatedCount > 0 && generatedStreamSum > 0 ? generatedTokenSum / (generatedStreamSum / 1e3) : null;
  const visibleTpsValue = visibleCount > 0 && visibleStreamSum > 0 ? visibleTokenSum / (visibleStreamSum / 1e3) : null;
  const cacheRate = cacheKnown > 0 && cacheDenominator > 0 ? cacheReadSum / cacheDenominator : null;
  return {
    generatedTokens: measure(generatedTokenKnown > 0 ? generatedTokenTotal : null, generatedTokenKnown, total, historyComplete),
    totalTokens: measure(prompt !== null && generated !== null ? prompt + generated : null, tokensKnown, total, historyComplete),
    inputTokens: measure(inputKnown > 0 ? inputSum : null, inputKnown, total, historyComplete && inputKnown === total),
    outputTokens: measure(outputKnown > 0 ? outputSum : null, outputKnown, total, historyComplete && outputKnown === total),
    reasoningTokens: measure(reasoningKnown > 0 ? reasoningSum : null, reasoningKnown, total, historyComplete && reasoningKnown === total),
    cacheReadTokens: measure(readKnown > 0 ? readSum : null, readKnown, total, historyComplete && readKnown === total),
    cacheWriteTokens: measure(writeKnown > 0 ? writeSum : null, writeKnown, total, historyComplete && writeKnown === total),
    cacheHitRate: measure(cacheRate, cacheKnown, total, historyComplete),
    avgTtftMs: measure(ttftCount ? ttftSum / ttftCount : null, ttftCount, total, historyComplete),
    streamMs: measure(streamCount ? streamSum : null, streamCount, total, historyComplete),
    afterStreamMs: measure(afterCount ? afterSum : null, afterCount, total, historyComplete),
    generatedTps: measure(generatedTpsValue, generatedCount, total, historyComplete),
    visibleTps: measure(visibleTpsValue, visibleCount, total, historyComplete),
    dataQualityCount
  };
}

// src/shared/cursors.ts
function encodeCursor(binding) {
  return Buffer.from(JSON.stringify(binding)).toString("base64url");
}
function decodeCursor(token, expected) {
  if (!token) return null;
  try {
    const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    if ("offset" in parsed || "page" in parsed) return null;
    if (parsed.sourceId !== expected.sourceId || parsed.kind !== expected.kind || parsed.scope !== expected.scope || parsed.revision !== expected.revision || parsed.sourceGeneration !== expected.sourceGeneration || parsed.settings !== expected.settings || (parsed.filter ?? "") !== (expected.filter ?? "") || (parsed.sort ?? "") !== (expected.sort ?? "")) return null;
    return typeof parsed.cursor === "string" ? parsed.cursor : null;
  } catch {
    return null;
  }
}

// src/shared/turns.ts
var SYNTHETIC_LEADING_TURN = "__leading_activity__";
function turnId(sessionId, userMessageId) {
  return `${sessionId}:${userMessageId}`;
}
function groupTurns(boundaries, activity, historyComplete = false, completeSessions = /* @__PURE__ */ new Set()) {
  const sessions = [.../* @__PURE__ */ new Set([...boundaries.map((b) => b.sessionId), ...activity.map((a) => a.sessionId)])];
  const turns = [];
  for (const sessionId of sessions) {
    const sorted = boundaries.filter((b) => b.sessionId === sessionId).sort((a, b) => a.createdAt - b.createdAt);
    const points = activity.filter((a) => a.sessionId === sessionId);
    const times = points.map((a) => a.createdAt);
    const sessionComplete = completeSessions.has(sessionId) || completeSessions.size === 0 && historyComplete;
    const firstBoundary = sorted[0]?.createdAt ?? Number.POSITIVE_INFINITY;
    const leading = points.filter((point) => point.createdAt < firstBoundary);
    if (leading.length > 0) {
      const start2 = Math.min(...leading.map((p) => p.createdAt));
      const ends = leading.map((p) => p.completedAt ?? p.createdAt);
      turns.push({
        turnId: turnId(sessionId, SYNTHETIC_LEADING_TURN),
        sessionId,
        userMessageId: SYNTHETIC_LEADING_TURN,
        startedAt: start2,
        endedAt: Math.max(...ends),
        partial: true,
        synthetic: true
      });
    }
    for (let index = 0; index < sorted.length; index += 1) {
      const boundary = sorted[index];
      const next = sorted[index + 1];
      const inTurn = points.filter((p) => p.createdAt >= boundary.createdAt && (!next || p.createdAt < next.createdAt));
      const ends = inTurn.map((p) => p.completedAt ?? p.createdAt);
      turns.push({
        turnId: turnId(sessionId, boundary.userMessageId),
        sessionId,
        userMessageId: boundary.userMessageId,
        startedAt: boundary.createdAt,
        endedAt: ends.length ? Math.max(...ends) : null,
        // Open-tail partialness is per session: an incomplete child never marks
        // an otherwise complete parent session partial.
        partial: !next && !sessionComplete
      });
    }
  }
  return turns;
}
function assignTurn(sessionId, createdAt, turns) {
  if (createdAt === null) return null;
  const sessionTurns = turns.filter((turn) => turn.sessionId === sessionId).sort((a, b) => a.startedAt - b.startedAt);
  const match = sessionTurns.find((turn, index) => createdAt >= turn.startedAt && (!sessionTurns[index + 1] || createdAt < sessionTurns[index + 1].startedAt));
  return match?.turnId ?? null;
}

// src/shared/tools.ts
function nearestRank(values, percentile) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(percentile / 100 * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}
function mergeIntervals(intervals) {
  const sorted = intervals.filter(([a, b]) => b >= a).sort((x, y) => x[0] - y[0]);
  const merged = [];
  for (const interval of sorted) {
    const last = merged[merged.length - 1];
    if (!last || interval[0] > last[1]) merged.push([interval[0], interval[1]]);
    else last[1] = Math.max(last[1], interval[1]);
  }
  return merged;
}
function unionMs(intervals) {
  return mergeIntervals(intervals).reduce((sum, [a, b]) => sum + (b - a), 0);
}
function clipInterval(interval, from, to) {
  const start2 = Math.max(interval[0], from);
  const end = Math.min(interval[1], to);
  return end >= start2 ? [start2, end] : null;
}
function stepToolOccupied(tools, streamed, completed) {
  const valid = [];
  let unresolvedCouldOverlap = false;
  for (const tool of tools) {
    if (tool.executed !== 1) continue;
    if (tool.ranAt !== null && tool.completedAt !== null && tool.completedAt >= tool.ranAt) {
      valid.push([tool.ranAt, tool.completedAt]);
    } else if (streamed !== null && completed !== null) {
      const candidateStart = tool.ranAt ?? tool.createdAt;
      const candidateEnd = tool.completedAt ?? completed;
      if (candidateStart === null || candidateEnd < streamed) continue;
      unresolvedCouldOverlap = true;
    } else {
      unresolvedCouldOverlap = true;
    }
  }
  const totalUnionMs = unionMs(valid);
  const totalAvailable = !unresolvedCouldOverlap;
  if (streamed === null || completed === null || completed < streamed || unresolvedCouldOverlap) {
    return { totalUnionMs, totalAvailable, afterStreamUnionMs: null, otherAfterStreamMs: null, residualAvailable: false };
  }
  const clipped = valid.map((interval) => clipInterval(interval, streamed, completed)).filter((v) => !!v);
  const afterStreamUnionMs = unionMs(clipped);
  return {
    totalUnionMs,
    totalAvailable,
    afterStreamUnionMs,
    otherAfterStreamMs: Math.max(0, completed - streamed - afterStreamUnionMs),
    residualAvailable: true
  };
}
function toolBreakdown(tools) {
  const groups = /* @__PURE__ */ new Map();
  for (const tool of tools) {
    const name = tool.name ?? "Unknown";
    const list = groups.get(name) ?? [];
    list.push(tool);
    groups.set(name, list);
  }
  return [...groups.entries()].map(([name, rows]) => {
    const executedRows = rows.filter((tool) => tool.executed === 1);
    const durations = executedRows.filter((tool) => tool.ranAt !== null && tool.completedAt !== null && tool.completedAt >= tool.ranAt).map((tool) => tool.completedAt - tool.ranAt);
    const completed = executedRows.filter((tool) => tool.status === "completed").length;
    const failed = executedRows.filter((tool) => tool.status === "error" || tool.errorType !== null).length;
    const unfinished = rows.length - completed - failed;
    return {
      name,
      calls: rows.length,
      executed: executedRows.length,
      completed,
      failed,
      unfinished,
      successRate: completed + failed > 0 ? completed / (completed + failed) : null,
      p50Ms: nearestRank(durations, 50),
      p95Ms: nearestRank(durations, 95),
      cumulativeRunMs: durations.reduce((sum, value) => sum + value, 0)
    };
  }).sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
}

// src/shared/retries.ts
function retryKey(record) {
  return `${record.sessionId}:${record.messageId ?? ""}:${record.attempt ?? ""}:${record.scheduledAt ?? ""}`;
}
function dedupeRetries(records) {
  const seenEvents = /* @__PURE__ */ new Set();
  const seenKeys = /* @__PURE__ */ new Set();
  const result = [];
  for (const record of records) {
    if (record.eventId && seenEvents.has(record.eventId)) continue;
    const key = retryKey(record);
    if (seenKeys.has(key)) continue;
    if (record.eventId) seenEvents.add(record.eventId);
    seenKeys.add(key);
    result.push(record);
  }
  return result;
}
function failureSummary(retries, executions, failedSteps, failedTools, coverage2, coverageProven = false, completedSteps = 0, interruptedSteps = 0) {
  const effectiveCoverage = coverageProven ? coverage2 : { ...coverage2, complete: false };
  return {
    retries: dedupeRetries(retries).length,
    failedSteps,
    failedExecutions: executions.filter((event) => event.kind === "session.execution.failed").length,
    failedTools,
    interruptions: executions.filter((event) => event.kind === "session.execution.interrupted").length,
    interruptedSteps,
    failureRateDenominator: completedSteps + failedSteps,
    // interruptions excluded
    coverage: effectiveCoverage,
    notice: "Retries are complete only for the period observed live. Earlier retries may be missing."
  };
}

// src/shared/cost.ts
var caveat = "Recorded by OpenCode; provider-reported or catalog estimate; not invoice truth.";
function reconcileCost(input) {
  const assistantComplete = input.assistantRecords.known === input.assistantRecords.total && input.historyComplete;
  const compactionComplete = input.compactionRecords.known === input.compactionRecords.total && input.historyComplete;
  const sessionComplete = input.sessionSnapshots > 0 && input.knownSessionSnapshots === input.sessionSnapshots && input.historyComplete;
  const effectiveAssistant = input.assistantCostUsd !== null ? input.assistantCostUsd : input.assistantRecords.total === 0 && input.historyComplete ? 0 : null;
  const effectiveCompaction = input.compactionCostUsd !== null ? input.compactionCostUsd : input.compactionRecords.total === 0 && input.historyComplete ? 0 : null;
  const remainderAvailable = effectiveAssistant !== null && effectiveCompaction !== null && assistantComplete && compactionComplete && sessionComplete;
  const remainder = remainderAvailable ? input.sessionCostUsd - (effectiveAssistant + effectiveCompaction) : null;
  const discrepancy = remainder !== null && Math.abs(remainder) > Math.max(0.01, Math.abs(input.sessionCostUsd) * 0.01);
  const assistant = {
    value: effectiveAssistant,
    coverage: { known: input.assistantRecords.known, total: input.assistantRecords.total, complete: assistantComplete }
  };
  const compaction = {
    value: effectiveCompaction,
    coverage: { known: input.compactionRecords.known, total: input.compactionRecords.total, complete: compactionComplete }
  };
  const session = {
    value: input.sessionCostUsd,
    coverage: { known: input.knownSessionSnapshots, total: input.sessionSnapshots, complete: sessionComplete }
  };
  return {
    assistantRecordedCost: assistant,
    compactionRecordedCost: compaction,
    sessionRecordedCost: session,
    unattributedRemainder: {
      value: remainder,
      coverage: { known: remainder !== null ? 1 : 0, total: 1, complete: remainder !== null }
    },
    discrepancyWarning: discrepancy,
    provenance: {
      assistant: { costSource: "assistant_message", costKind: "reported_or_estimated" },
      compaction: { costSource: "compaction_message", costKind: "reported_or_estimated" },
      session: { costSource: "session_cumulative", costKind: "reported_or_estimated", observedAt: input.cumulativeObservedAt }
    },
    labels: {
      assistant: "Assistant recorded cost",
      compaction: "Compaction recorded cost",
      session: input.sessionLabel ?? "Session recorded total",
      remainder: "Unattributed cumulative remainder",
      caveat
    }
  };
}

// src/shared/contracts.ts
function ok(data) {
  return { ok: true, data };
}
function fail(code, message, retryable = false) {
  return { ok: false, error: { code, message, retryable } };
}

// src/service/api.ts
var DEFAULT_SETTINGS = { retentionDays: 90, includeArchived: false, backfillLimit: 50 };
var clamp = (value, fallback, max) => value === null || !Number.isFinite(value) || value < 1 ? fallback : Math.min(Math.floor(value), max);
var scopeOf = (search) => search.get("scope") === "tree" ? "tree" : "own";
var outcomeOf = (step) => step.outcome ?? (step.errorType !== null ? "failed" : step.timing.firstToken !== null ? "completed" : "timing_unavailable");
var jobDto = (row) => row ? {
  jobId: row.job_id,
  sessionId: row.session_id,
  scope: row.scope,
  mode: row.mode,
  trigger: row.trigger ?? "manual",
  state: row.state,
  currentSession: row.current_session ?? null,
  pagesCommitted: Number(row.pages_committed ?? 0),
  sessionsTotal: Number(row.sessions_total ?? 0),
  sessionsCompleted: Number(row.sessions_completed ?? 0),
  errorClass: row.error_class ?? null,
  startedAt: Number(row.started_at ?? 0),
  finishedAt: row.finished_at ?? null,
  updatedAt: Number(row.updated_at ?? 0)
} : null;
function cursorBinding(ctx, kind, scope) {
  return {
    sourceId: ctx.source.sourceId,
    kind,
    scope,
    revision: String(ctx.store.aggregateVersion("global")),
    sourceGeneration: String(ctx.source.generationValue),
    settings: JSON.stringify(ctx.backfill.settings)
  };
}
var storeTools = (ctx, id) => typeof ctx.store.allTools === "function" ? ctx.store.allTools(id) : [];
var storeBoundaries = (ctx, id) => typeof ctx.store.userBoundaries === "function" ? ctx.store.userBoundaries(id) : [];
var storeCompactions = (ctx, id) => typeof ctx.store.compactionUsage === "function" ? ctx.store.compactionUsage(id) : [];
var storeRetries = (ctx, id) => typeof ctx.store.retries === "function" ? ctx.store.retries(id) : [];
var storeExecutions = (ctx, id) => typeof ctx.store.executionEvents === "function" ? ctx.store.executionEvents(id) : [];
function sessionItem(snapshot, isCurrent = false) {
  const unknown = snapshot.historyState === "unknown";
  return {
    sessionId: snapshot.sessionId,
    parentId: snapshot.parentId ?? null,
    projectId: snapshot.projectId ?? null,
    activityAt: snapshot.activityAt ?? null,
    indexedSteps: unknown ? null : snapshot.indexedCount,
    historyComplete: unknown ? null : snapshot.historyState === "complete",
    archived: unknown ? null : !!snapshot.archived,
    deleted: unknown ? null : !!snapshot.deleted,
    isCurrent
  };
}
var currentPlaceholder = (sessionId) => ({
  sessionId,
  parentId: null,
  projectId: null,
  createdAt: null,
  activityAt: null,
  archived: 0,
  deleted: 0,
  historyState: "unknown",
  indexedCount: 0,
  oldestIndexedAt: null,
  newestIndexedAt: null,
  liveCaptureStart: null,
  costUsd: null,
  input: null,
  output: null,
  reasoning: null,
  cacheRead: null,
  cacheWrite: null,
  observedAt: null
});
function membersFor(ctx, sessionId, scope, includeArchived) {
  if (scope === "own") return [sessionId];
  const nodes = ctx.store.allSessions(includeArchived).map((s) => ({
    id: s.sessionId,
    parentId: s.parentId,
    archived: !!s.archived,
    deleted: !!s.deleted
  }));
  const tree = collectTree(sessionId, nodes, includeArchived);
  return tree.order.includes(sessionId) ? tree.order : [sessionId, ...tree.order];
}
function historyCoverage(ctx, snapshots) {
  const hasFull = snapshots.some((s) => !!ctx.store.getChain(s.sessionId, "messages:full"));
  const hasRecent = snapshots.some((s) => !!ctx.store.getChain(s.sessionId, "messages:recent"));
  const completeSessions = snapshots.filter((s) => s.historyState === "complete").length;
  return {
    mode: hasFull ? "full" : hasRecent ? "recent" : null,
    archivedIncluded: ctx.backfill.settings.includeArchived,
    discoveredSessions: snapshots.length,
    completeSessions,
    indexedSessions: snapshots.filter((s) => s.indexedCount > 0).length,
    complete: snapshots.length > 0 && completeSessions === snapshots.length
  };
}
var loadSteps = (ctx, members) => members.flatMap((id) => ctx.store.allSteps(id)).sort((a, b) => (b.timing.created ?? 0) - (a.timing.created ?? 0) || a.messageId.localeCompare(b.messageId));
var loadSnapshots = (ctx, members) => members.map((id) => ctx.store.sessionSnapshot(id)).filter((s) => !!s);
var loadTools = (ctx, members) => members.flatMap((id) => storeTools(ctx, id).map((tool) => ({ ...tool, sessionId: id })));
var loadBoundaries = (ctx, members) => members.flatMap((id) => storeBoundaries(ctx, id).map((b) => ({ ...b, sessionId: id })));
var loadRetries = (ctx, members) => members.flatMap((id) => storeRetries(ctx, id));
var loadExecutions = (ctx, members) => members.flatMap((id) => storeExecutions(ctx, id));
var loadCompactions = (ctx, members) => members.flatMap((id) => storeCompactions(ctx, id));
function coverageFlags(coverage2, snapshots) {
  const historyComplete = coverage2.complete && snapshots.length > 0 && snapshots.every((s) => s.historyState === "complete");
  const completeSessions = new Set(snapshots.filter((s) => s.historyState === "complete").map((s) => s.sessionId));
  return { historyComplete, completeSessions };
}
var modelOfStep = (step) => step?.providerId && step.modelId ? `${step.providerId}/${step.modelId}${step.modelVariant ? `#${step.modelVariant}` : ""}` : null;
function agentModelMaps(allSteps) {
  const agentBySession = /* @__PURE__ */ new Map();
  const modelBySession = /* @__PURE__ */ new Map();
  for (const step of allSteps) {
    if (step.agent && !agentBySession.has(step.sessionId)) agentBySession.set(step.sessionId, step.agent);
    const model = modelOfStep(step);
    if (model && !modelBySession.has(step.sessionId)) modelBySession.set(step.sessionId, model);
  }
  return { agentBySession, modelBySession };
}
function depthOf(id, nodes) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  let depth = 0;
  let current = id;
  const seen = /* @__PURE__ */ new Set([id]);
  while (depth < 64) {
    const parent = byId.get(current)?.parentId;
    if (!parent || seen.has(parent)) break;
    seen.add(parent);
    current = parent;
    depth += 1;
  }
  return depth;
}
function treeIndexed(nodes, indexed, order) {
  const children = /* @__PURE__ */ new Map();
  for (const node of nodes) {
    if (!node.parentId) continue;
    const list = children.get(node.parentId) ?? [];
    list.push(node.id);
    children.set(node.parentId, list);
  }
  const result = /* @__PURE__ */ new Map();
  for (const id of order) {
    const stack = [id];
    let total = 0;
    const seen = /* @__PURE__ */ new Set();
    while (stack.length) {
      const current = stack.pop();
      if (seen.has(current)) continue;
      seen.add(current);
      total += indexed.get(current) ?? 0;
      for (const child of children.get(current) ?? []) stack.push(child);
    }
    result.set(id, total);
  }
  return result;
}
function stepsRoute(ctx, scope, members, search) {
  const limit = clamp(Number(search.get("limit")), 20, 50);
  const binding = cursorBinding(ctx, "steps", scope);
  const before = decodeCursor(search.get("cursor"), binding);
  const allSteps = loadSteps(ctx, members);
  const index = before ? allSteps.findIndex((s) => s.messageId === before) : -1;
  const start2 = before ? index >= 0 ? index + 1 : 0 : 0;
  const slice = allSteps.slice(start2, start2 + limit);
  if (slice.length === 0) return ok({ items: [], nextCursor: null, overflowCount: 0 });
  const boundaryRows = loadBoundaries(ctx, members);
  const snapshots = loadSnapshots(ctx, members);
  const { historyComplete, completeSessions } = coverageFlags(historyCoverage(ctx, snapshots), snapshots);
  const turns = groupTurns(
    boundaryRows,
    allSteps.map((s) => ({ sessionId: s.sessionId, createdAt: s.timing.created, completedAt: s.timing.completed })).filter((v) => v.createdAt !== null),
    historyComplete,
    completeSessions
  );
  const items = slice.map((s) => {
    const tokens = stepTokens(s.tokens);
    const rates = stepRates(s.tokens, s.timing);
    const known = Object.values(s.tokens).filter((v) => v !== null).length;
    return {
      sessionId: s.sessionId,
      messageId: s.messageId,
      createdAt: s.timing.created,
      turnId: assignTurn(s.sessionId, s.timing.created, turns),
      agent: s.agent,
      model: modelOfStep(s),
      ttftMs: rates.ttftMs,
      generatedTps: rates.generatedTps,
      visibleTps: rates.visibleTps,
      streamMs: rates.streamMs,
      afterStreamMs: rates.afterStreamMs,
      promptTokens: tokens.promptTokens,
      generatedTokens: tokens.generatedTokens,
      inputTokens: s.tokens.input,
      outputTokens: s.tokens.output,
      reasoningTokens: s.tokens.reasoning,
      cacheReadTokens: s.tokens.cacheRead,
      cacheWriteTokens: s.tokens.cacheWrite,
      cacheHitRate: tokens.cacheHitRate,
      costUsd: s.costUsd,
      costSource: s.costSource,
      costKind: s.costKind,
      dataQualityCount: rates.dataQualityCount,
      status: outcomeOf(s),
      outcome: outcomeOf(s),
      eventStatus: s.eventStatus ?? null,
      partial: s.outcome === "timing_unavailable" || s.timing.firstToken === null,
      coverage: { known, total: 5, complete: known === 5 }
    };
  });
  return ok({
    items,
    nextCursor: allSteps.length > start2 + limit ? encodeCursor({ ...binding, cursor: slice[slice.length - 1].messageId }) : null,
    overflowCount: Math.max(0, allSteps.length - start2 - items.length)
  });
}
function treeRoute(ctx, sessionId, includeArchived, members, search) {
  const limit = clamp(Number(search.get("limit")), 100, 200);
  const binding = cursorBinding(ctx, "tree", "tree");
  const before = decodeCursor(search.get("cursor"), binding);
  const nodes = ctx.store.allSessions(includeArchived).map((s) => ({
    id: s.sessionId,
    parentId: s.parentId,
    archived: !!s.archived,
    deleted: !!s.deleted
  }));
  const tree = collectTree(sessionId, nodes, includeArchived);
  const indexed = new Map(nodes.map((n) => [n.id, ctx.store.sessionSnapshot(n.id)?.indexedCount ?? 0]));
  const totals = treeIndexed(nodes, indexed, tree.order);
  const index = before ? tree.order.indexOf(before) : -1;
  const start2 = before ? index >= 0 ? index + 1 : 0 : 0;
  const pageIds = tree.order.slice(start2, start2 + limit);
  if (pageIds.length === 0) return ok({ items: [], nextCursor: null, overflowCount: Math.max(0, tree.order.length - start2) });
  const allSteps = loadSteps(ctx, members);
  const executionRows = loadExecutions(ctx, members);
  const toolRows = loadTools(ctx, members);
  const { agentBySession } = agentModelMaps(allSteps);
  const stateEvents = /* @__PURE__ */ new Map();
  let stateOrder = 0;
  const pushStateEvent = (sid, at, state) => {
    if (!sid || at === null || !Number.isFinite(at)) return;
    const list = stateEvents.get(sid) ?? [];
    list.push({ at, order: stateOrder++, state });
    stateEvents.set(sid, list);
  };
  for (const event of executionRows) {
    let state = null;
    if (event.kind.includes("interrupted")) state = "interrupted";
    else if (event.kind.includes("failed")) state = "failed";
    else if (event.kind.includes("started") || event.kind.includes("running")) state = "active";
    else if (["succeeded", "completed", "finished"].some((k) => event.kind.includes(k))) state = "idle";
    if (state) pushStateEvent(event.sessionId, event.at, state);
  }
  for (const step of allSteps) {
    const outcome = outcomeOf(step);
    const state = outcome === "interrupted" ? "interrupted" : outcome === "failed" ? "failed" : "idle";
    pushStateEvent(step.sessionId, step.timing.completed ?? step.timing.created ?? step.eventAt ?? null, state);
  }
  for (const tool of toolRows) {
    pushStateEvent(
      tool.sessionId,
      tool.completedAt ?? tool.ranAt ?? tool.createdAt,
      tool.status === "error" || tool.errorType !== null ? "failed" : "idle"
    );
  }
  const latestState = /* @__PURE__ */ new Map();
  for (const [sid, events] of stateEvents) {
    events.sort((a, b) => a.at - b.at || a.order - b.order);
    latestState.set(sid, events[events.length - 1].state);
  }
  const stateOf = (sid) => latestState.get(sid) ?? "idle";
  const interruptedBySession = /* @__PURE__ */ new Map();
  for (const step of allSteps) {
    if (step.outcome === "interrupted") interruptedBySession.set(step.sessionId, (interruptedBySession.get(step.sessionId) ?? 0) + 1);
  }
  const rows = pageIds.map((sid) => {
    const snapshot = ctx.store.sessionSnapshot(sid);
    const node = nodes.find((n) => n.id === sid);
    const memberOutcomes = allSteps.filter((step) => step.sessionId === sid).map(outcomeOf);
    const status = memberOutcomes.includes("interrupted") ? "interrupted" : memberOutcomes.includes("failed") ? "failed" : memberOutcomes.includes("timing_unavailable") ? "timing_unavailable" : "completed";
    return {
      sessionId: sid,
      parentId: node.parentId,
      depth: depthOf(sid, nodes),
      marker: sid === tree.rootId ? tree.marker : "none",
      archived: !!snapshot?.archived,
      deleted: !!snapshot?.deleted,
      indexedSteps: indexed.get(sid) ?? 0,
      treeIndexedSteps: totals.get(sid) ?? 0,
      historyComplete: snapshot?.historyState === "complete",
      interruptedSteps: interruptedBySession.get(sid) ?? 0,
      status,
      agent: agentBySession.get(sid) ?? null,
      state: stateOf(sid)
    };
  });
  return ok({
    items: rows,
    nextCursor: tree.order.length > start2 + limit ? encodeCursor({ ...binding, cursor: tree.order[start2 + limit - 1] }) : null,
    overflowCount: Math.max(0, tree.order.length - start2 - rows.length)
  });
}
function breakdownRoute(ctx, scope, members, search) {
  const limit = clamp(Number(search.get("limit")), 20, 50);
  const kind = search.get("kind") ?? "agents";
  const requestedSort = search.get("sort") ?? "";
  const sortable = kind === "agents" || kind === "models";
  const sort = sortable && ["cost", "tokens", "steps", "latency"].includes(requestedSort) ? requestedSort : "cost";
  const baseBinding = cursorBinding(ctx, "breakdowns", scope);
  const binding = { ...baseBinding, filter: kind, sort: sortable ? sort : "" };
  const allSteps = loadSteps(ctx, members);
  const snapshots = loadSnapshots(ctx, members);
  const { historyComplete } = coverageFlags(historyCoverage(ctx, snapshots), snapshots);
  let items;
  if (kind === "tools") {
    items = toolBreakdown(loadTools(ctx, members));
  } else if (kind === "failures") {
    const toolRows = loadTools(ctx, members);
    const retryRows = loadRetries(ctx, members);
    const executionRows = loadExecutions(ctx, members);
    const failedSteps = allSteps.filter((s) => s.errorType !== null && outcomeOf(s) !== "interrupted").length;
    const failedTools = toolRows.filter((t) => t.status === "error" || t.errorType !== null).length;
    const completedSteps = allSteps.filter((s) => s.outcome === "completed" || s.outcome === void 0 && s.errorType === null && s.timing.firstToken !== null).length;
    items = [failureSummary(
      retryRows,
      executionRows,
      failedSteps,
      failedTools,
      { known: allSteps.length, total: allSteps.length, complete: historyComplete },
      false,
      completedSteps,
      allSteps.filter((s) => outcomeOf(s) === "interrupted").length
    )];
  } else {
    const groups = /* @__PURE__ */ new Map();
    for (const step of allSteps) {
      const key = kind === "models" ? `${step.providerId ?? "Unknown"}/${step.modelId ?? "Unknown"}${step.modelVariant ? `#${step.modelVariant}` : ""}` : step.agent ?? "Unknown";
      const list = groups.get(key) ?? [];
      list.push(step);
      groups.set(key, list);
    }
    const totalCost = allSteps.reduce((sum, s) => sum + (s.costUsd ?? 0), 0);
    items = [...groups.entries()].map(([label, rows]) => {
      const agg = aggregateSteps(rows);
      const knownCostRows = rows.filter((s) => s.costUsd !== null);
      const cost = knownCostRows.reduce((sum, s) => sum + s.costUsd, 0);
      const costKnownInGroup = knownCostRows.length;
      return {
        id: label,
        label,
        steps: rows.length,
        generatedTokens: agg.generatedTokens.value,
        totalTokens: agg.totalTokens.value,
        recordedCostUsd: costKnownInGroup > 0 ? cost : null,
        avgTtftMs: agg.avgTtftMs.value,
        generatedTps: agg.generatedTps.value,
        share: totalCost > 0 ? cost / totalCost : null,
        coverage: {
          metric: { known: agg.generatedTokens.coverage.known, total: rows.length, complete: agg.generatedTokens.coverage.complete && historyComplete },
          cost: { known: costKnownInGroup, total: rows.length, complete: costKnownInGroup === rows.length && historyComplete }
        },
        partial: !historyComplete || !agg.generatedTokens.coverage.complete || !agg.totalTokens.coverage.complete || !agg.avgTtftMs.coverage.complete || !agg.generatedTps.coverage.complete || costKnownInGroup < rows.length
      };
    });
    const sortValue = (group) => {
      if (sort === "cost") return group.recordedCostUsd ?? -1;
      if (sort === "tokens") return group.totalTokens ?? -1;
      if (sort === "steps") return group.steps;
      return group.avgTtftMs ?? -1;
    };
    items.sort((a, b) => sortValue(b) - sortValue(a) || a.label.localeCompare(b.label));
  }
  const before = decodeCursor(search.get("cursor"), binding);
  const index = before ? items.findIndex((item) => item.id ?? item.label ?? item.name === before) : -1;
  const start2 = before ? index >= 0 ? index + 1 : 0 : 0;
  const slice = items.slice(start2, start2 + limit);
  const idOf = (item) => String(item.id ?? item.label ?? item.name ?? "");
  return ok({
    items: slice,
    nextCursor: items.length > start2 + limit ? encodeCursor({ ...binding, cursor: idOf(slice[slice.length - 1]) }) : null,
    overflowCount: Math.max(0, items.length - start2 - slice.length)
  });
}
function summaryRoute(ctx, sessionId, scope, members, search) {
  const allSteps = loadSteps(ctx, members);
  const snapshots = loadSnapshots(ctx, members);
  const toolRows = loadTools(ctx, members);
  const retryRows = loadRetries(ctx, members);
  const executionRows = loadExecutions(ctx, members);
  const compactions = loadCompactions(ctx, members);
  const agg = aggregateSteps(allSteps);
  const coverage2 = historyCoverage(ctx, snapshots);
  const complete = coverage2.complete && snapshots.length > 0 && snapshots.every((s) => s.historyState === "complete");
  let assistantKnownCount = 0;
  let assistantCostSum = 0;
  let completedCount = 0;
  let interruptedCount = 0;
  const failedStepRows = [];
  for (const s of allSteps) {
    if (s.costUsd !== null) {
      assistantKnownCount += 1;
      assistantCostSum += s.costUsd;
    }
    if (s.outcome === "completed" || s.outcome === void 0 && s.errorType === null && s.timing.firstToken !== null) completedCount += 1;
    const outcome = outcomeOf(s);
    if (s.errorType !== null && outcome !== "interrupted") failedStepRows.push(s);
    if (outcome === "interrupted") interruptedCount += 1;
  }
  const assistantCost = assistantKnownCount > 0 ? assistantCostSum : null;
  const failedExecutions = executionRows.filter((e) => e.kind.includes("failed") || e.kind.includes("interrupted"));
  const failedTools = toolRows.filter((t) => t.status === "error" || t.errorType !== null);
  const hasFailureSource = retryRows.length > 0 || failedExecutions.length > 0 || failedTools.length > 0 || failedStepRows.length > 0;
  let failureEvents = [];
  if (hasFailureSource) {
    const stepByMessage = retryRows.length > 0 ? new Map(allSteps.map((s) => [s.messageId, s])) : null;
    const maps = failedExecutions.length > 0 || failedTools.length > 0 ? agentModelMaps(allSteps) : null;
    failureEvents = [
      ...retryRows.map((r) => ({
        at: r.scheduledAt,
        kind: "retry",
        sessionId: r.sessionId,
        agent: stepByMessage?.get(r.messageId ?? "")?.agent ?? null,
        model: modelOfStep(r.messageId ? stepByMessage?.get(r.messageId) : void 0),
        attempt: r.attempt,
        errorType: r.errorType,
        errorStatus: r.errorStatus
      })),
      ...failedExecutions.map((e) => ({
        at: e.at,
        kind: e.kind.includes("interrupted") ? "execution_interrupted" : "execution_failed",
        sessionId: e.sessionId,
        agent: maps?.agentBySession.get(e.sessionId) ?? null,
        model: maps?.modelBySession.get(e.sessionId) ?? null,
        attempt: null,
        errorType: e.errorType,
        errorStatus: e.errorStatus
      })),
      ...failedStepRows.map((s) => ({
        at: s.timing.created ?? s.eventAt ?? null,
        kind: "step_failed",
        sessionId: s.sessionId,
        agent: s.agent,
        model: modelOfStep(s),
        attempt: null,
        errorType: s.errorType,
        errorStatus: s.errorStatus
      })),
      ...failedTools.map((t) => ({
        at: t.ranAt ?? t.createdAt ?? null,
        kind: "tool_failed",
        sessionId: t.sessionId,
        agent: maps?.agentBySession.get(t.sessionId) ?? null,
        model: maps?.modelBySession.get(t.sessionId) ?? null,
        attempt: null,
        errorType: t.errorType ?? null,
        errorStatus: t.errorStatus ?? null
      }))
    ].sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || a.kind.localeCompare(b.kind)).slice(0, 50);
  }
  const cumulativeKnown = snapshots.length > 0 && snapshots.every((s) => [s.input, s.output, s.reasoning, s.cacheRead, s.cacheWrite].every((v) => v !== null));
  const cumulativeComplete = cumulativeKnown && complete;
  const totalTokens = cumulativeKnown ? measure(
    snapshots.reduce((sum, s) => sum + (s.input ?? 0) + (s.cacheRead ?? 0) + (s.cacheWrite ?? 0) + (s.output ?? 0) + (s.reasoning ?? 0), 0),
    snapshots.length,
    snapshots.length,
    cumulativeComplete
  ) : agg.totalTokens;
  const compactionKnownRows = compactions.filter((c) => c.costUsd !== null);
  const compactionCost = compactionKnownRows.length ? compactionKnownRows.reduce((sum, c) => sum + c.costUsd, 0) : null;
  const sessionCosts = snapshots.map((s) => s.costUsd).filter((v) => v !== null);
  const sessionCost = sessionCosts.length ? sessionCosts.reduce((a, b) => a + b, 0) : null;
  const reconciliation = reconcileCost({
    assistantCostUsd: assistantCost,
    assistantRecords: { known: assistantKnownCount, total: allSteps.length },
    compactionCostUsd: compactionCost,
    compactionRecords: { known: compactionKnownRows.length, total: compactions.length },
    sessionCostUsd: sessionCost,
    historyComplete: complete,
    sessionSnapshots: snapshots.length,
    knownSessionSnapshots: sessionCosts.length,
    cumulativeObservedAt: snapshots[0]?.observedAt ?? null,
    sessionLabel: scope === "tree" ? "Sum of session recorded totals" : "Session recorded total"
  });
  const assistantKnown = assistantCost !== null;
  const compactionKnown = compactionCost !== null;
  const indexedFallback = assistantKnown || compactionKnown ? (assistantCost ?? 0) + (compactionCost ?? 0) : null;
  const costKnownAll = snapshots.length > 0 && sessionCosts.length === snapshots.length;
  const sessionRecordedCost = sessionCost !== null ? measure(sessionCost, sessionCosts.length, snapshots.length, costKnownAll && complete) : measure(
    indexedFallback,
    assistantKnownCount + compactionKnownRows.length,
    allSteps.length + compactions.length,
    false
  );
  const costLabel = sessionCost !== null ? scope === "tree" ? "Sum of session recorded totals" : "Session recorded total" : assistantKnown || compactionKnown ? "Indexed recorded cost" : "Recorded cost unavailable";
  let toolOccupiedMs;
  let otherAfterStreamMs;
  if (toolRows.length === 0) {
    let residualSum = 0;
    let afterKnown = 0;
    for (const step of allSteps) {
      const streamed = step.timing.streamed;
      const completed = step.timing.completed;
      if (streamed !== null && completed !== null && completed >= streamed) {
        afterKnown += 1;
        residualSum += completed - streamed;
      }
    }
    toolOccupiedMs = measure(
      allSteps.length > 0 ? 0 : null,
      allSteps.length,
      allSteps.length,
      complete && allSteps.length === allSteps.length
    );
    otherAfterStreamMs = measure(
      afterKnown > 0 ? residualSum : null,
      afterKnown,
      allSteps.length,
      complete
    );
  } else {
    const toolsByMessage = /* @__PURE__ */ new Map();
    for (const tool of toolRows) {
      const key = tool.messageId ?? "";
      const list = toolsByMessage.get(key) ?? [];
      list.push(tool);
      toolsByMessage.set(key, list);
    }
    const occupancy = allSteps.map((step) => stepToolOccupied(toolsByMessage.get(step.messageId) ?? [], step.timing.streamed, step.timing.completed));
    const occupiedKnown = occupancy.filter((o) => o.totalAvailable).length;
    toolOccupiedMs = measure(
      allSteps.length > 0 ? occupancy.reduce((sum, o) => sum + o.totalUnionMs, 0) : null,
      occupiedKnown,
      allSteps.length,
      complete && occupiedKnown === allSteps.length
    );
    const afterKnown = occupancy.filter((o) => o.residualAvailable && o.otherAfterStreamMs !== null).length;
    otherAfterStreamMs = measure(afterKnown ? occupancy.reduce((sum, o) => sum + (o.otherAfterStreamMs ?? 0), 0) : null, afterKnown, allSteps.length, complete);
  }
  const failures = failureSummary(
    retryRows,
    executionRows,
    failedStepRows.length,
    failedTools.length,
    { known: allSteps.length, total: allSteps.length, complete },
    false,
    completedCount,
    interruptedCount
  );
  const latestSteps = allSteps.slice(0, 5).map((s) => {
    const tokens = stepTokens(s.tokens);
    const rates = stepRates(s.tokens, s.timing);
    const known = Object.values(s.tokens).filter((v) => v !== null).length;
    return {
      messageId: s.messageId,
      createdAt: s.timing.created,
      agent: s.agent,
      model: modelOfStep(s),
      ttftMs: rates.ttftMs,
      generatedTps: rates.generatedTps,
      streamMs: rates.streamMs,
      afterStreamMs: rates.afterStreamMs,
      costUsd: s.costUsd,
      costSource: s.costSource,
      costKind: s.costKind,
      status: outcomeOf(s),
      outcome: outcomeOf(s),
      eventStatus: s.eventStatus ?? null,
      partial: s.outcome === "timing_unavailable" || s.timing.firstToken === null,
      promptTokens: tokens.promptTokens,
      generatedTokens: tokens.generatedTokens,
      cacheHitRate: tokens.cacheHitRate,
      dataQualityCount: rates.dataQualityCount,
      coverage: { known, total: 5, complete: known === 5 }
    };
  });
  return ok({
    sessionId,
    scope,
    scopeSessionIds: members,
    historyCoverage: coverage2,
    aggregateVersion: ctx.store.aggregateVersion("global"),
    captureState: ctx.captureState,
    localReady: ctx.localReady,
    sourceGeneration: ctx.source.generationValue,
    sourceChanged: ctx.source.changed,
    totalTokens,
    tokenComposition: {
      input: agg.inputTokens,
      output: agg.outputTokens,
      reasoning: agg.reasoningTokens,
      cacheRead: agg.cacheReadTokens,
      cacheWrite: agg.cacheWriteTokens,
      cacheHitRate: agg.cacheHitRate
    },
    sessionRecordedCost,
    costLabel,
    costSource: sessionCost !== null ? "session_cumulative" : assistantKnown || compactionKnown ? "indexed_recorded" : null,
    costKind: sessionCost !== null || assistantKnown || compactionKnown ? "reported_or_estimated" : null,
    observedAt: snapshots[0]?.observedAt ?? null,
    avgTtftMs: agg.avgTtftMs,
    generatedTps: agg.generatedTps,
    streamMs: agg.streamMs,
    afterStreamMs: agg.afterStreamMs,
    toolOccupiedMs,
    otherAfterStreamMs,
    dataQualityCount: agg.dataQualityCount,
    reconciliation,
    failures,
    failureEvents,
    latestSteps,
    indexedSteps: allSteps.length,
    historyComplete: complete,
    // findJobForSession already returns a normalized camelCase JobDTO; mapping
    // it through jobDto (a raw-row mapper) would blank every field.
    backfillJob: typeof ctx.backfill.findJobForSession === "function" ? ctx.backfill.findJobForSession(sessionId, scope) : null
  });
}
function handleApi(method, pathname, search, ctx, body) {
  if (pathname === "/v1/status") {
    return ok({
      localReady: ctx.localReady,
      captureState: ctx.captureState,
      localBindMs: ctx.localBindMs,
      storageReadyMs: ctx.storageReadyMs,
      sourceGeneration: ctx.source.generationValue,
      sourceChanged: ctx.source.changed,
      queueDepth: ctx.live.queueDepth,
      lastEventAt: ctx.live.lastEventAt,
      lastResyncAt: ctx.live.lastResyncAt,
      eventGapCount: ctx.live.eventGapCount ?? 0,
      resyncSessions: typeof ctx.live.resyncSessions !== "undefined" ? ctx.live.resyncSessions : [],
      watchLeases: typeof ctx.live.watchedSessions !== "undefined" ? ctx.live.watchedSessions : [],
      captureMode: ctx.live.captureMode ?? "live",
      permissionRequired: !!ctx.live.permissionRequired,
      streamReady: !!ctx.live.streamReady,
      resyncComplete: !!ctx.live.resyncComplete,
      currentSessionId: typeof ctx.store.getCurrentHostSession === "function" ? ctx.store.getCurrentHostSession(ctx.source.sourceId) : null,
      ...(() => {
        const listed = typeof ctx.store.listJobs === "function" ? ctx.store.listJobs(ctx.source.sourceId) : { items: [], total: 0 };
        return {
          backfillJobs: listed.items.map(jobDto).filter((job) => !!job).slice(0, 10),
          backfillJobsOverflowCount: Math.max(0, listed.total - 10)
        };
      })(),
      capabilities: ["opencode"]
    });
  }
  if (pathname === "/v1/sessions" && method === "GET") {
    const limit = clamp(Number(search.get("limit")), 20, 100);
    const binding = cursorBinding(ctx, "sessions", "own");
    const before = decodeCursor(search.get("cursor"), binding);
    const currentId = typeof ctx.store.getCurrentHostSession === "function" ? ctx.store.getCurrentHostSession(ctx.source.sourceId) : null;
    const known = new Set(ctx.store.knownSessionIds());
    const rest = ctx.store.recentSessions(1e4, ctx.backfill.settings.includeArchived).filter((snapshot) => snapshot.sessionId !== currentId && (!snapshot.parentId || !known.has(snapshot.parentId))).map((snapshot) => ({ snapshot, isCurrent: false }));
    const current = currentId ? [{ snapshot: ctx.store.sessionSnapshot(currentId) ?? currentPlaceholder(currentId), isCurrent: true }] : [];
    const all = [...current, ...rest];
    const index = before ? all.findIndex((entry) => entry.snapshot.sessionId === before) : -1;
    const start2 = before ? index >= 0 ? index + 1 : 0 : 0;
    const rows = all.slice(start2, start2 + limit);
    return ok({
      items: rows.map((entry) => sessionItem(entry.snapshot, entry.isCurrent)),
      nextCursor: rows.length === limit && start2 + limit < all.length ? encodeCursor({ ...binding, cursor: rows[rows.length - 1].snapshot.sessionId }) : null,
      overflowCount: Math.max(0, all.length - start2 - rows.length)
    });
  }
  if (pathname === "/v1/settings") {
    if (method === "POST") {
      const input = body ?? {};
      const settings = {
        retentionDays: input.retentionDays === "forever" || typeof input.retentionDays === "number" && input.retentionDays >= 1 ? input.retentionDays : DEFAULT_SETTINGS.retentionDays,
        includeArchived: typeof input.includeArchived === "boolean" ? input.includeArchived : DEFAULT_SETTINGS.includeArchived,
        backfillLimit: clamp(typeof input.backfillLimit === "number" ? input.backfillLimit : null, 50, 100)
      };
      ctx.store.setSettings(settings);
      if (typeof ctx.store.applyRetention === "function") ctx.store.applyRetention(settings.retentionDays);
      return ok(settings);
    }
    return ok(ctx.store.getSettings(DEFAULT_SETTINGS));
  }
  if (pathname === "/v1/data/clear" && method === "POST") {
    if (body?.confirmation !== "CLEAR_METRICS") {
      return fail("CONFIRMATION_REQUIRED", "Type CLEAR_METRICS to confirm.", false);
    }
    const wasRunning = typeof ctx.live.isRunning === "boolean" ? ctx.live.isRunning : false;
    if (typeof ctx.backfill.cancelAll === "function") ctx.backfill.cancelAll();
    if (typeof ctx.live.stop === "function") ctx.live.stop();
    if (typeof ctx.source.bump === "function") ctx.source.bump();
    ctx.store.clearAllMetrics();
    if (typeof ctx.live.resetAfterClear === "function") ctx.live.resetAfterClear();
    if (typeof ctx.store.checkpoint === "function") ctx.store.checkpoint();
    if (wasRunning && typeof ctx.live.start === "function") ctx.live.start();
    if (typeof ctx.rerunResolution === "function") ctx.rerunResolution();
    return ok({ cleared: true });
  }
  const jobMatch = /^\/v1\/jobs\/([^/]+)$/.exec(pathname);
  if (jobMatch) {
    const row = ctx.store.getJob(decodeURIComponent(jobMatch[1]));
    if (!row) return fail("NOT_FOUND", "Unknown job.", false);
    return ok(jobDto(row));
  }
  const match = /^\/v1\/session\/([^/]+)(?:\/(steps|tree|breakdowns|backfill|backfill\/cancel))?$/.exec(pathname);
  if (!match) return fail("NOT_FOUND", "Unknown route.", false);
  const sessionId = decodeURIComponent(match[1]);
  const sub = match[2] ?? "";
  const scope = scopeOf(search);
  ctx.backfill.touch(sessionId);
  if (sub === "backfill" && method === "POST") {
    const input = body ?? {};
    const requestScope = input.scope;
    const requestMode = input.mode;
    const trigger = input.trigger === void 0 ? "manual" : input.trigger;
    if (requestScope !== "own" && requestScope !== "tree" || requestMode !== "recent" && requestMode !== "full" || trigger !== "panel-open" && trigger !== "manual" || trigger === "panel-open" && (requestScope !== "own" || requestMode !== "recent")) {
      return fail("INVALID_REQUEST", "Invalid scope, mode or trigger.", false);
    }
    if (trigger === "panel-open") {
      if (typeof ctx.store.setCurrentHostSession === "function" && ctx.store.setCurrentHostSession(sessionId, ctx.source.sourceId)) ctx.store.bumpAggregate("global");
    }
    const result = ctx.backfill.start(sessionId, requestScope, requestMode, trigger);
    return ok({ ...result, job: jobDto(ctx.store.getJob(result.jobId)) });
  }
  if (sub === "backfill/cancel" && method === "POST") {
    const bodyScope = body?.scope;
    const cancelScope = bodyScope === "tree" || bodyScope === "own" ? bodyScope : scope;
    return ok({ cancelled: ctx.backfill.cancel(sessionId, cancelScope) });
  }
  const includeArchived = ctx.backfill.settings.includeArchived;
  const members = membersFor(ctx, sessionId, scope, includeArchived);
  if (typeof ctx.live.watch === "function") for (const id of [sessionId, ...members]) ctx.live.watch(id);
  if (sub === "steps" && method === "GET") return stepsRoute(ctx, scope, members, search);
  if (sub === "tree" && method === "GET") return treeRoute(ctx, sessionId, includeArchived, members, search);
  if (sub === "breakdowns" && method === "GET") return breakdownRoute(ctx, scope, members, search);
  if (sub !== "" || method !== "GET") return fail("NOT_FOUND", "Unknown route.", false);
  return summaryRoute(ctx, sessionId, scope, members, search);
}

// src/service/source-resolution.ts
var transientCodes = /* @__PURE__ */ new Set([
  "SOURCE_UNAVAILABLE",
  "RATE_LIMITED",
  "NETWORK_ERROR",
  "JSON_INACTIVITY",
  "ABORTED",
  "REDIRECT_REFUSED",
  "TRANSFER_CAP_EXCEEDED",
  "CAP_EXCEEDED"
]);
async function resolveSourceAndResync(ctx) {
  const { client, source, live, backfill, reconcile, setCaptureState } = ctx;
  const generation = source.capture();
  setCaptureState("resolving_source");
  live.pauseFrames();
  try {
    const page = await client.get("/api/session?parentID=null&order=desc&limit=100");
    if (!source.isValid(generation)) return { ok: false, kind: "stale" };
    const decoded = decodeSessionPage(page);
    const sessions = decoded.items.map((item) => normalizeSession(item)?.id).filter((id) => !!id);
    const projects = decoded.items.map((item) => normalizeSession(item)?.projectId).filter((id) => !!id);
    const rotated = source.registerStable(sessions, projects);
    if (rotated) {
      backfill.cancelAll();
      reconcile.stop();
      live.restartForSourceRotation();
    }
    live.setSourceResolutionGeneration(source.capture());
    live.lastResyncAt = Date.now();
    live.completeInitialResync();
    live.resumeFrames();
    return { ok: true, rotated };
  } catch (error) {
    const code = error?.code ?? "";
    const status = error?.status;
    if (code === "PERMISSION_REQUIRED" || status === 401 || status === 403) {
      source.blockReads();
      setCaptureState("permission_required");
      live.stop();
      return { ok: false, kind: "permission" };
    }
    if (status === 404 || status === 405 || status === 501) {
      setCaptureState("history_only");
      live.resumeFrames();
      return { ok: false, kind: "unsupported" };
    }
    if (code === "INVALID_RESPONSE" || transientCodes.has(code)) return { ok: false, kind: "source_failure" };
    return { ok: false, kind: "source_failure" };
  }
}
function ignoreCaptureState(current, next, pending = false) {
  return (current === "source_failure" || pending) && !["resolving_source", "history_only", "permission_required"].includes(next);
}
async function resolveWithBackoff(ctx, delays = [100, 200, 400, 800, 1600, 3e3]) {
  let attempts = 0;
  for (; ; ) {
    attempts += 1;
    const outcome = await resolveSourceAndResync(ctx);
    if (outcome.ok || outcome.kind === "permission" || outcome.kind === "unsupported") {
      return { outcome, attempts };
    }
    const delay = delays[attempts - 1];
    if (delay === void 0) return { outcome, attempts };
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

// src/service/main.ts
var startedAt = Date.now();
function writeJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store"
  });
  res.end(text);
}
async function start() {
  const env = readEnv();
  let store = null;
  let source = null;
  let live = null;
  let reconcile = null;
  let backfill = null;
  let runResolution = async () => false;
  let localReady = false;
  let localBindMs = null;
  let storageReadyMs = null;
  let captureState = "starting_local";
  const server = (0, import_node_http.createServer)((req, res) => {
    if (!bearerOk(req, env.token)) {
      writeJson(res, 401, fail("UNAUTHORIZED", "Authorization required.", false));
      return;
    }
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${env.port}`);
    if (url.pathname === "/health") {
      if (!localReady) {
        writeJson(res, 503, fail("LOCAL_FAILURE", "Storage is not ready yet.", true));
        return;
      }
      writeJson(res, 200, { ok: true, version: "1.0.0" });
      return;
    }
    if (!localReady) {
      writeJson(res, 503, fail("LOCAL_FAILURE", "Storage is not ready yet.", true));
      return;
    }
    const handle = (body) => {
      const ctx = {
        store,
        source,
        live,
        backfill,
        localReady,
        localBindMs,
        storageReadyMs,
        captureState,
        rerunResolution: () => {
          void runResolution("clear");
        }
      };
      const result = handleApi(req.method ?? "GET", url.pathname, url.searchParams, ctx, body);
      const status = result.ok && url.pathname.endsWith("/backfill") && req.method === "POST" ? 202 : result.ok ? 200 : 400;
      writeJson(res, status, result);
    };
    if (req.method === "POST" || req.method === "PUT") {
      readBody(req, handle, (code) => {
        const status = code === "TOO_LARGE" ? 413 : 400;
        const message = code === "TOO_LARGE" ? "Request body too large." : "Request body must be valid JSON.";
        writeJson(res, status, fail(code, message, false));
      });
    } else handle();
  });
  await new Promise((resolve) => server.listen(env.port, "127.0.0.1", resolve));
  localBindMs = Date.now() - startedAt;
  try {
    store = new Store(env.dataDir);
    localReady = true;
    storageReadyMs = Date.now() - startedAt;
    captureState = "resolving_source";
  } catch {
    process.exitCode = 1;
    server.close();
    return;
  }
  source = new SourceState(store);
  const client = new OpenCodeClient(env.opencodeUrl, env.token);
  const emitter = new Emitter(env, (sessionId) => {
    const nodes = store.allSessions(true).map((snapshot) => ({
      id: snapshot.sessionId,
      parentId: snapshot.parentId,
      archived: !!snapshot.archived,
      deleted: !!snapshot.deleted
    }));
    return collectTree(sessionId, nodes, true).rootId;
  }, (_sessionId) => store.aggregateVersion("global"));
  let resyncDone = false;
  let resolutionPending = false;
  let resolutionOrigin = "startup";
  let stickyFailure = false;
  let scheduledOrigin = null;
  let resolutionTimer = null;
  let resolutionBackoffMs = 1e3;
  const scheduleResolutionRetry = () => {
    if (resolutionTimer || !resolutionPending) return;
    if (scheduledOrigin === null) scheduledOrigin = resolutionOrigin;
    const delay = resolutionBackoffMs;
    resolutionBackoffMs = Math.min(resolutionBackoffMs * 2, 3e4);
    resolutionTimer = setTimeout(() => {
      resolutionTimer = null;
      const origin = scheduledOrigin ?? resolutionOrigin;
      scheduledOrigin = null;
      retryResolutionNow(origin);
    }, delay);
    resolutionTimer.unref?.();
  };
  const maybeLive = () => {
    if (resyncDone && captureState !== "permission_required" && captureState !== "history_only" && captureState !== "source_failure" && live?.readyForLive) captureState = "live";
  };
  const onChanged = (sessionId) => {
    live?.markProcessed(sessionId);
    emitter.hint(sessionId, store.aggregateVersion(sessionId));
    maybeLive();
  };
  const permissionFailure = () => {
    captureState = "permission_required";
    live?.stop();
  };
  reconcile = new Reconciler(client, store, source, onChanged, permissionFailure);
  backfill = new Backfill(client, store, source, onChanged, permissionFailure, () => live?.dirtySessions ?? []);
  live = new LiveCapture(client, store, source, {
    onSessionChanged: onChanged,
    onReconcile: (sessionId) => reconcile.schedule(sessionId),
    onFirstCommit: () => {
      maybeLive();
    },
    onCaptureState: (state) => {
      if (ignoreCaptureState(captureState, state, resolutionPending)) return;
      if (state === "history_only") captureState = "history_only";
      else if (captureState !== "history_only") captureState = state;
    },
    onResync: () => {
      live.lastResyncAt = Date.now();
    },
    onPermissionRequired: (state) => {
      captureState = state;
      live?.stop();
    },
    onReconnectResolve: async () => {
      const caller = stickyFailure ? scheduledOrigin ?? resolutionOrigin : "reconnect";
      const ok2 = await runResolution(caller);
      if (ok2) {
        resolutionPending = false;
        maybeLive();
      }
      return ok2;
    }
  });
  const resolutionContext = () => ({
    client,
    store,
    source,
    live,
    backfill,
    reconcile,
    setCaptureState: (state) => {
      if (stickyFailure && state === "resolving_source") return;
      captureState = state;
    }
  });
  const applyResolutionOutcome = (outcome, caller) => {
    if (outcome.ok) {
      resolutionPending = false;
      stickyFailure = false;
      scheduledOrigin = null;
      if (resolutionTimer) {
        clearTimeout(resolutionTimer);
        resolutionTimer = null;
      }
      resolutionBackoffMs = 1e3;
      resyncDone = true;
      if (captureState === "source_failure") captureState = "catching_up";
      maybeLive();
      return true;
    }
    if (outcome.kind === "permission" || outcome.kind === "unsupported") return false;
    resyncDone = false;
    resolutionPending = true;
    scheduleResolutionRetry();
    if (caller === "reconnect" && !stickyFailure && captureState !== "source_failure") {
      captureState = live?.streamReady ? "catching_up" : "reconnecting";
      return false;
    }
    stickyFailure = true;
    captureState = "source_failure";
    return false;
  };
  runResolution = async (caller) => {
    if (!stickyFailure || caller !== "reconnect") resolutionOrigin = caller;
    const { outcome } = await resolveWithBackoff(resolutionContext());
    return applyResolutionOutcome(outcome, caller);
  };
  const retryResolutionNow = (origin) => {
    void resolveSourceAndResync(resolutionContext()).then((outcome) => applyResolutionOutcome(outcome, origin));
  };
  captureState = "catching_up";
  live.pauseFrames();
  live.start();
  const resolved = await runResolution("startup");
  if (resolved) backfill.resumeOnStartup();
  const shutdown = () => {
    if (resolutionTimer) {
      clearTimeout(resolutionTimer);
      resolutionTimer = null;
    }
    scheduledOrigin = null;
    captureState = "stopped";
    live?.stop();
    reconcile?.stop();
    server.close(() => {
      store?.close();
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
void start().catch(() => {
  process.exitCode = 1;
});

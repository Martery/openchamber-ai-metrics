# Bug-fix specification: current-chat discovery, live readiness, and backfill jobs

- **Status:** Implementation-ready, focused worker pass
- **Date:** 2026-11-28
- **Target:** OpenChamber 2.7.3+; verify against real 2.8 and floor 2.7.3 hosts
- **Code scope:** Existing service, panel, SQLite store, and tests only

## 1. Problem statement

The installed service is locally ready and has the `opencode` grant, but it does not become useful for the chat the host has open:

1. `GET /v1/sessions` is empty and SQLite has no sessions, jobs, or sync state.
2. The host has a current session and `GET /api/session/active` returns it, but the service never durably represents that session.
3. `Backfill.discover()` sends `GET /api/session/:id` directly to `normalizeSession()`. Newer hosts wrap the session in `{ data: Session.Info }`; normalization therefore returns `null`, ancestor traversal stops, and descendant discovery never starts.
4. `LiveCapture.readyForLive` requires `firstCommitSeen`, which is set only by a newly committed live final step. Source resolution and initial resync can succeed while the event stream produces only `server.connected` and heartbeats, leaving the panel in `catching_up` indefinitely.
5. Opening the panel does not request a recent backfill. The existing manual controls can also coalesce into the wrong mode, and `recent` currently follows every cursor instead of reading one newest page.
6. Job state is available only through `GET /v1/jobs/:id`; status and summary DTOs do not expose it, so the panel cannot reliably show queued/running/completed/failed progress or errors.

The fix must make the current chat discoverable and measurable without requiring a new assistant event, while keeping history completeness honest and avoiding an automatic full scan.

## 2. Root causes

| ID | Root cause | Consequence |
|---|---|---|
| RC-1 | Transport envelopes are interpreted inconsistently at call sites. Session detail is wrapped on 2.8 but bare on the floor; message-list code correctly expects `{ data, cursor }`. | Session normalization returns `null`; a global unwrap would break message pagination. |
| RC-2 | The service learns the host-selected session only indirectly, and discovery is not scope-aware. | No durable current-session row; own/recent work can unnecessarily scan descendants. |
| RC-3 | Live readiness is coupled to a live final-step commit rather than stream and resync readiness. | Idle but healthy captures remain `catching_up`. |
| RC-4 | Panel open has no idempotent recent-backfill trigger; `recent` is not one-page, and active-job lookup ignores requested mode. | Empty panels stay empty; controls may return a recent job when full was requested. |
| RC-5 | Job progress is persisted but not projected into status/summary/panel state, and page progress is not saved during a long session walk. | Failures and completion are invisible or stale. |

## 3. Scope and non-goals

### In scope

- Fail-closed route-specific decoding for session/message details, session/message pages, newest tails, resync tails, and fallback pages.
- Durable representation of the host-selected current chat, including a child session.
- Scope-aware ancestor/root/descendant discovery.
- Readiness based on source resolution, stream readiness, and completed resync, not a new live event.
- One-page automatic recent backfill on panel open; explicit recent/full job semantics.
- Job DTO/status/panel visibility and per-page progress.
- Shared contract updates, an opt-in real-host smoke script/package script, and regenerated panel/service artifacts.
- Real-host opt-in smoke plus hermetic fake/fixture coverage.

### Non-goals

- No new OpenCode capability, upstream route, write, prompt, plugin, or session mutation.
- No unfiltered event stream, delta subscription, transcript rendering, or content persistence.
- No automatic full backfill or automatic tree scan on panel open.
- No redesign of source identity, retention, cost reconciliation, metric formulas, or panel layout.
- No change to the OpenChamber SDK floor or package format.
- No speculative support for undocumented response shapes. Support the observed 2.8 and 2.7.3 shapes below and fail closed on malformed data.

## 4. Upstream response boundary

### 4.1 Required shape matrix

| Route/use | OpenChamber/OpenCode 2.8 shape | Floor 2.7.3 shape | Decoder result |
|---|---|---|---|
| `GET /api/session/:id` | `{ data: Session.Info }` | Bare `Session.Info` | Bare validated session object |
| `GET /api/session?parentID=...` (startup, root, descendants) | `{ data: Session.Info[], cursor: { next, previous? } }` | Same paged envelope | `{ items, nextCursor }` |
| `GET /api/session/:id/message` (recent/full backfill) | `{ data: Message.Info[], cursor: { next, previous? } }` | Same paged envelope, including supported `{ info, parts }` message rows | Validated `{ data, cursor }` envelope |
| Newest-message tail validation | Same message-list envelope | Same message-list envelope | Validated `{ data, cursor }` envelope |
| Reconnect/resync tail and final-message list fallback | Same message-list envelope | Same message-list envelope | Validated `{ data, cursor }` envelope |
| `GET /api/session/:id/message/:messageID` | `{ data: Message.Info }` | Bare `Message.Info` | Bare validated message object |

The 2.8 wrapped detail/list shapes are specified by the V2 OpenAPI contract. The bare floor detail shapes are already represented by the repository's 2.7.3 fixtures and tests. Archive state has two dialects: floor `Session.Info.archived: boolean`, and 2.8 `Session.Info.time.archived` timestamp. A finite `time.archived` value (including 0) means archived; absent/null means not archived. Normalize either to the internal boolean flag; never use `time.updated` as activity or archive time.

`GET /api/session/active` may contain the selected busy session, but it is only a prioritization hint. It is not selection authority; the panel's `host.onReady` session is authoritative.

### 4.2 Fail-closed boundary rules

1. Keep `OpenCodeClient.get()` a raw JSON transport. Do **not** globally unwrap `data`.
2. Add route decoders in the OpenCode adapter layer:
   - `decodeSessionDetail(payload, expectedSessionId)`
   - `decodeSessionPage(payload)`
   - `decodeMessageDetail(payload, expectedMessageId)`
   - `decodeMessagePage(payload)`
3. A **plain object** is non-null, `typeof value === "object"`, and not an array. Do not accept class instances or primitives as envelopes.
4. Detail rules:
   - If the payload has an own `data` property, `data` must be a plain object with a non-empty string `id` exactly matching the requested ID. Otherwise throw `INVALID_RESPONSE`.
   - When `data` is present, never fall back to a top-level `id`, even if the top level looks valid.
   - The bare form is accepted only when `data` is absent and the payload itself is a plain object with the matching non-empty string `id`.
5. Page rules:
   - The envelope must be a plain object.
   - `data` must be an array.
   - `cursor` must be a plain object; `cursor.next` is required and must be a string or `null`.
   - `cursor.previous` is optional, but when present must be a string or `null`.
   - Every item must be a plain object with a valid non-empty ID. Session pages require `item.id`; message pages require `item.id` or the already-supported floor wrapper `item.info.id`. Empty-string IDs are invalid.
   - Any malformed item rejects the whole page before normalization, commit, cursor advancement, or completeness updates. A malformed page is never treated as an empty page.
6. `decodeSessionPage()` returns `{ items, nextCursor }`. `decodeMessagePage()` validates and returns the existing `{ data, cursor }` shape so message backfill code does not change envelope expectations.
7. Keep `normalizeSession()` and `normalizeMessage()` transport-agnostic. Pass decoded bare detail objects and validated page rows to them; do not teach the normalizers to recursively search arbitrary envelopes.
8. Apply session-detail decoding in `Backfill.discover()`, `Reconciler.refresh()`, and `LiveCapture.lifecycle()`. Apply session-page decoding in startup source resolution and descendant discovery.
9. Apply message-detail decoding in `readFinalMessage()`. Apply message-page decoding to recent/full backfill, newest-tail validation, reconnect/resync tails, and every final-message list-fallback page. All continue to use `cursor.next`; none may use `cursor.previous`.
10. Decode only allowlisted metric/identity fields. Never retain or log the raw response, title, text, reasoning, tool input/output, or upstream error body.

## 5. Behavioral requirements

### 5.1 Current chat and discovery

1. The panel must explicitly announce the host-selected session when it opens or the host selects a different chat. Use the existing backfill POST with `trigger: "panel-open"`; do not infer the current chat from the newest root session.
2. A `panel-open` request must synchronously record the current session ID for the active source before returning its job response. Store it under a source-namespaced meta key such as `current_host_session:<sourceId>`.
3. Changing the current host session must invalidate local list cursors by bumping the global aggregate revision. Manual backfill of a historical chat must not change the host-current pointer.
4. `GET /v1/sessions` builds one canonical ordered list before applying any panel cursor:
   1. the current host session's snapshot, or a synthetic placeholder if undiscovered;
   2. existing roots and locally known orphans, excluding the current ID;
   3. cursor/limit applied to that canonical list.
   The current item is first even when it is a non-root child. A synthetic placeholder uses the known ID and `null` for unknown parent/project/activity/indexed/history/archive/delete fields; never fabricate timestamps or counts. Discovery replaces it with the real snapshot.
5. The service cursor anchors the ID of the last returned canonical item, including a synthetic current item. A `limit=1` first page containing only an undiscovered current child must return a usable next cursor; the next page starts at the first root/orphan rather than repeating or dropping the current item.
6. Discovery must persist the selected session first, then follow `parentID` to the highest reachable ancestor. A detail response must match the requested ID.
7. `scope=own` performs selected-session and ancestor discovery only. It must not issue descendant-list requests.
8. `scope=tree` additionally performs breadth-first descendant discovery using paginated `parentID` pages. Preserve `parentID` on every continuation, omit `order` when a cursor is present, retain visited guards, and enforce a BFS depth guard of 64. A cursor cycle or depth-limit result is incomplete/failure rather than success.
9. Ancestor failures are distinct from selected-session failures:
   - Selected detail 404 fails the job `NOT_FOUND` and creates no session row.
   - Ancestor detail 404 stops ancestor traversal. Keep the selected row and its real `parentID`, treat it as orphan/ancestor-unavailable for tree resolution, and do not invent a parent. Own backfill may continue; tree work pauses incomplete with `PARENT_UNAVAILABLE`.
   - A parent cycle stops traversal with `PARENT_CYCLE`; an ancestor or BFS depth over 64 stops with `DEPTH_LIMIT`. Own backfill may continue; tree work pauses incomplete. Previously committed rows remain and tree history stays partial.
10. All discovery writes remain generation-checked. A source rotation must discard old-source results and leave old jobs/chains in the old namespace.

### 5.2 Capture state and readiness

1. Remove `firstCommitSeen` from `readyForLive` and from `emitState()`'s live decision. It may remain an internal diagnostic, but it must never gate readiness.
2. Readiness is exactly:

   ```ts
   running
   && sourceResolutionGeneration === source.capture() // current-generation resolution succeeded
   && streamReady
   && resyncComplete
   && resyncRequired.size === 0
   && !source.readBlocked
   && !historyOnly
   ```

3. `sourceResolutionGeneration` is cleared on stop, source rotation, and confirmed clear, and is set only after generation-checked resolution succeeds. Only initial startup resync or reconnect resync may remove entries from `resyncRequired` or set `resyncComplete=true`. Backfill, reconcile, discovery, and ordinary live-message commits must not call the resync-only completion path or satisfy readiness. Decouple the dirty queue from resync state: successful ordinary processing may clear a session's dirty flag, but never clears `resyncRequired` or changes `resyncComplete`.
4. Initial resync is successful source resolution plus the existing generation-checked startup work. It does **not** require a message page, a discovery row, or a new live event to commit.
5. Call `completeInitialResync()` only after source resolution succeeds and its generation is still current. On source rotation, resolve/register the new source before marking resync complete.
6. A confirmed clear stops capture, bumps the generation, clears metric rows/jobs/chains while preserving source identity/current-session metadata, resets transient state, restarts the filtered stream, and reruns generation-checked source resolution plus startup resync. It must not call `completeInitialResync()` directly as a substitute for that work.
7. Emit `catching_up` when reconnect resync starts. Because reconnect invalidates the generation, the reconnect path must rerun generation-checked source-resolution validation before completing resync. Stream loss/backoff is `reconnecting`; successful resync with the stream still down remains `catching_up`; successful resync plus a newly ready stream becomes `live`.
8. A stream that emits only `server.connected` and heartbeats must transition from `catching_up` to `live` once the exact readiness expression holds.
9. SSE status handling is explicit:
   - 401/403 → `permission_required`; block reads and stop retries.
   - A filter-specific 400 negotiates the existing fallback filter; if that also returns 400, enter `history_only`.
   - 404, 405, or 501 → `history_only`; never subscribe unfiltered.
   - 429, any 5xx, or network/transport failure → retain live mode and enter reconnect backoff.
10. Backfill jobs and partial history do not change capture state. A healthy live capture can legitimately show `live` with `Partial history`.

### 5.3 Recent and full backfill

1. `recent` means exactly one successful newest message page per resolved member. Start with `order=desc&limit=N`; never follow `cursor.next` in recent mode.
2. Automatic panel-open recent backfill is always `scope=own`, even if the panel is currently displaying tree scope. It performs no descendant scan and creates no full job.
3. Use `N = min(settings.backfillLimit, 50)` for automatic recent, clamped to at least 1. Manual recent uses the configured limit within the existing 1–100 bounds.
4. The size-failure ladder is monotonic: `N > 50 → 50`, then `N > 10 → 10`, then `N > 1 → 1`; at `N=1`, fail `CAP_EXCEEDED`, retain committed rows, and leave history partial. A configured initial limit of 100 therefore tries 100, 50, 10, then 1. Failed attempts do not increment `pagesCommitted`; the one successful recent page does.
5. Persist the recent chain as a one-page operation: `chain_id=messages:recent`, `cursor=null`, `complete=1`, and filters including `recentOnePage: true`, `sourceGeneration`, `order`, `limit`, and `headIds`. Here `complete` means the recent pass finished, **not** that history is complete. Session history remains partial/recent.
6. A **completed recent predicate** is all of: the latest own/recent job for the source/session is `completed`; the recent chain exists with `cursor=null` and `complete=1`; its filters declare `recentOnePage=true` and the current `sourceGeneration`. Only this predicate permits an automatic request to return a completed no-op.
7. Full mode keeps existing semantics: follow `cursor.next&limit=N` without `order` until exhaustion, reconcile the newest tail, re-run tree discovery, and after the final yield mark complete only when every member's full chain/history is complete, the newest tail and tree validate, the run token/source generation are current, and the live dirty queue is empty. Complete chains may skip page walking, but never skip newest-tail/tree validation. A nonempty dirty queue leaves the job paused/incomplete.
8. Existing explicit jobs may resume after restart. No new full job may be created automatically by panel open, source resolution, or a theme/locale snapshot.

### 5.4 Trigger and job state machine

1. Serialize work through one shared runner lane keyed by `(sourceId, sessionId, scope)`. Different sources/scopes may run independently, subject to the existing upstream semaphore. Each run attempt has an unforgeable in-memory run token.
2. Every runner must recheck its run token and cancellation state after **every** await and immediately before **every** database write, chain/history update, job transition, and emit. An invalidated runner performs no further writes; the superseding/cancel request owns the authoritative paused state. It may not commit another page or advance a cursor.
3. Request decisions are evaluated in this order:

| Request/condition | Required behavior |
|---|---|
| Panel opens with host session `S` | POST `{ scope:"own", mode:"recent", trigger:"panel-open" }` once for `S`; record `S` as host-current. |
| Repeated `onReady` for the same `S` | No second request from the panel. Service coalescing still applies. |
| Any recent request while a full job is queued/running/paused in the lane | Return that full job unchanged; never downgrade or resume it implicitly. |
| Automatic request + paused recent | Resume the same recent job (`resumed:true`). |
| Automatic request + failed recent | Create a new recent job (`resumed:false`). |
| Automatic request + completed recent predicate | Return the completed recent job without an upstream page (`resumed:true`, no state change). |
| Manual **Load chat metrics** with no cached metrics | Start manual recent, as the empty-state action intends. |
| Manual **Load recent** + queued/running recent | Coalesce the same job. |
| Manual **Load recent** + paused recent | Resume the same job. |
| Manual **Load recent** + completed/failed recent | Create a new recent job at the newest head. |
| Confirmed **Clear metric data** | Preserve source/current-session metadata; the panel re-announces the current session because jobs/chains were cleared. |
| Manual **Backfill full** + queued/running/paused full | Coalesce or resume the same full job. |
| Manual **Backfill full** + queued/running recent | Invalidate the recent run token, mark recent `paused` with `errorClass=SUPERSEDED_BY_FULL`, create a full job, and queue the full runner behind the recent lane. |
| Manual **Backfill full** + paused recent | Mark it `SUPERSEDED_BY_FULL` if needed and queue full behind the lane. |
| Manual **Backfill full** + completed/failed/no job | Create a full validation job. |
| Host switches to `T` | Select `T`, record it as current, and apply the automatic recent rules. |

4. `resumed:true` means the request reused an existing job record: active coalescing, paused resume, unchanged full, or completed automatic no-op. It does not reset progress. `resumed:false` means a new job record was created.
5. New jobs start with `pagesCommitted=0`, `sessionsCompleted=0`, and `startedAt=0`. Resumed jobs preserve their original `startedAt`, committed page/session counts, and current cursor chains. The first actual run sets `startedAt` once.
6. Chain retention:
   - Full chains are always retained across pause/failure/source-generation-safe resume.
   - A recent chain is retained only when it satisfies the completed recent predicate. A new recent attempt after completed/failed work resets the recent chain to the newest head; explicit manual recent also resets a completed recent chain. The full chain is never deleted by recent work.
   - Superseding recent retains its committed rows and job progress but invalidates its run token; the new full job has its own zeroed counters and uses/retains the full chain.
7. Cancel invalidates the run token and prevents future page writes. A full job waiting behind recent must not start until the recent runner has released the lane. Startup resume uses the same lane/token rules and never launches two runners for one key.

### 5.5 Progress and panel visibility

1. Save `pagesCommitted` after every successful page commit, not only after a whole session finishes.
2. After discovery, set `sessionsTotal`. Increment `sessionsCompleted` only after a member finishes the requested mode with a valid generation.
3. Persist `queued`, `running`, `paused`, `completed`, and `failed` transitions with `updatedAt`; set `startedAt` on first run and `finishedAt` on completed/failed. Paused jobs remain resumable and have no `finishedAt`.
4. `/v1/status` exposes at most 10 current-source jobs, active/resumable states first (`queued`, `running`, `paused`), then terminal states, ordered by `updated_at DESC, job_id DESC`. `backfillJobsOverflowCount = max(0, totalCurrentSourceJobs - 10)`. The selected summary exposes the active or latest job for that session/scope.
5. The panel must display job state, mode/scope, current session, pages committed, session progress when known, and a safe error label. Null session-list metrics/archive/deleted values render as **Unknown**, not zero/false/partial. Completed recent must say that history is still partial; failed must say committed data was retained and offer the manual retry controls.
6. The panel tracks the latest relevant POST job by request sequence plus selected session/scope and prefers it over status/summary job projections for polling. Out-of-order or stale responses cannot replace it.
7. Poll `GET /v1/jobs/:id` at a bounded interval (about 750–1000 ms) only while that job is queued/running. Stop on completed/failed/paused, selection change, clear, teardown, or `document.hidden`; refresh sessions/summary exactly once when polling stops. Becoming visible again may refresh and resume polling if the tracked job is still queued/running. Polling is local and must not trigger upstream reads by itself.
8. Job errors use a static extension-authored label allowlist keyed by `errorClass`; unknown classes map to the generic failed label. Never render `error.message`, an upstream body, credentials, paths, transcript text, or raw provider errors.

| `errorClass` | Static panel label |
|---|---|
| `PERMISSION_REQUIRED` | Permission required. Cached metrics are preserved. |
| `NOT_FOUND` | Chat unavailable. |
| `PARENT_UNAVAILABLE`, `PARENT_CYCLE`, `DEPTH_LIMIT` | Parent history unavailable; tree history is incomplete. |
| `CURSOR_CYCLE` | Pagination cursor loop; history is incomplete. |
| `CAP_EXCEEDED`, `TRANSFER_CAP_EXCEEDED` | Response too large; committed data was retained. |
| `INVALID_RESPONSE` | OpenCode returned invalid data; committed data was retained. |
| `SOURCE_UNAVAILABLE`, `RATE_LIMITED`, `NETWORK_ERROR`, `REDIRECT_REFUSED`, `JSON_INACTIVITY` | OpenCode is temporarily unavailable; retry when ready. |
| `ABORTED`, `STALE_BATCH`, `SOURCE_ROTATED`, `SUPERSEDED_BY_FULL` | Job stopped; committed data was retained. |
| `BACKFILL_FAILED` or unknown | Backfill failed; committed data was retained. |

## 6. API and DTO changes

### 6.1 Shared DTOs

```ts
type BackfillTrigger = 'panel-open' | 'manual';

type BackfillRequest = {
  scope: Scope;
  mode: 'recent' | 'full';
  trigger?: BackfillTrigger;
};

type JobDTO = {
  jobId: string;
  sessionId: string;
  scope: Scope;
  mode: 'recent' | 'full';
  trigger: BackfillTrigger;
  state: 'queued' | 'running' | 'paused' | 'completed' | 'failed';
  currentSession: string | null; // member currently being processed by this job
  pagesCommitted: number;
  sessionsTotal: number;
  sessionsCompleted: number;
  errorClass: string | null;
  startedAt: number; // 0 until first run; preserved on resume
  finishedAt: number | null;
  updatedAt: number;
};

type SessionListItem = {
  sessionId: string;
  parentId: string | null;
  projectId: string | null;
  activityAt: number | null;
  indexedSteps: number | null;
  historyComplete: boolean | null;
  archived: boolean | null;
  deleted: boolean | null;
  isCurrent: boolean;
};

type StatusDTO = {
  // existing fields...
  currentSessionId: string | null; // host-selected chat, not job progress
  backfillJobs: JobDTO[]; // hard cap 10, active/resumable first
  backfillJobsOverflowCount: number;
};

type SummaryDTO = {
  // existing fields...
  backfillJob: JobDTO | null; // active first, otherwise latest for session/scope
};
```

### 6.2 Routes

- `POST /v1/session/:sessionId/backfill`
  - Require `scope` (`own|tree`) and `mode` (`recent|full`); missing/invalid values return HTTP 400 `INVALID_REQUEST`.
  - Optional `trigger` accepts only `panel-open|manual` and defaults to `manual`. `panel-open` is valid only with `scope=own` and `mode=recent`; other combinations return HTTP 400 `INVALID_REQUEST`.
  - For `panel-open`, record the source-scoped current-session pointer before starting/coalescing work.
  - Return HTTP 202 with exactly `{ ok: true, data: { jobId, resumed, job: JobDTO } }`.
- `GET /v1/jobs/:id` returns `{ ok: true, data: JobDTO }` through the same DTO mapper as POST; never return snake_case rows.
- `GET /v1/sessions` builds the canonical current-first list, excludes the current ID from roots/orphans, then applies cursor/limit. Cursor anchors the last returned canonical item ID, including a synthetic current item.
- `GET /v1/status` and selected-session summary include the bounded job projections above.
- No upstream OpenCode API contract changes.

### 6.3 Storage

Add a transactional schema migration (version 7) for:

- `jobs.trigger TEXT NOT NULL DEFAULT 'manual'`
- `jobs.sessions_total INTEGER NOT NULL DEFAULT 0`
- `jobs.sessions_completed INTEGER NOT NULL DEFAULT 0`
- `jobs.started_at INTEGER NOT NULL DEFAULT 0`
- `jobs.finished_at INTEGER`

Migration rules:

- Legacy `started_at=0` rows copy `updated_at`; genuinely queued jobs created by the new build keep `started_at=0` until first run.
- Legacy terminal jobs (`completed`/`failed`) set `finished_at=updated_at`; paused jobs keep it `NULL`.
- Add source-aware indexes for active/lane lookup and recent-job ordering, including `(source_id, session_id, scope, updated_at DESC, job_id DESC)` and `(source_id, state, updated_at DESC, job_id DESC)`. All latest-job queries use deterministic `updated_at DESC, job_id DESC` tie-breaking.
- Extend `saveJob()` and add bounded current-source job queries. Keep job primary keys and source isolation unchanged.
- Store the host-current pointer under `current_host_session:<sourceId>` (or another `source_%`-namespaced key) and preserve it when metric rows/jobs/chains are cleared.
- Persist only allowlisted `errorClass` values: `PERMISSION_REQUIRED`, `NOT_FOUND`, `PARENT_UNAVAILABLE`, `PARENT_CYCLE`, `DEPTH_LIMIT`, `CURSOR_CYCLE`, `CAP_EXCEEDED`, `TRANSFER_CAP_EXCEEDED`, `SOURCE_UNAVAILABLE`, `RATE_LIMITED`, `NETWORK_ERROR`, `REDIRECT_REFUSED`, `JSON_INACTIVITY`, `INVALID_RESPONSE`, `ABORTED`, `STALE_BATCH`, `SOURCE_ROTATED`, `SUPERSEDED_BY_FULL`, and `BACKFILL_FAILED`. Map `EMPTY_RESPONSE` to `INVALID_RESPONSE`, `REQUEST_FAILED` to `SOURCE_UNAVAILABLE`, and every unknown error to `BACKFILL_FAILED`; never persist raw error text.

## 7. State transitions

| Current | Event | Next | Notes |
|---|---|---|---|
| `starting_local` | SQLite ready | `resolving_source` | Local readiness remains separate. |
| `resolving_source` | resolution started, stream/resync pending | `catching_up` | Active startup work only. |
| `catching_up` | exact readiness expression succeeds | `live` | No new event or first commit required. |
| `live` | SSE end/timeout/cap or reconnect required | `reconnecting` | Invalidate stale reads/batches. |
| `reconnecting` | reconnect resync starts | `catching_up` | Emit explicitly when resync starts. |
| `catching_up` | resync complete, stream still down | `catching_up` | Waiting only on reconnect. |
| `catching_up` | resync complete + stream ready + no required resync | `live` | Heartbeat-only stream is sufficient. |
| any | confirmed clear | `resolving_source` → `catching_up` | Rerun source resolution/startup resync; no direct completion shortcut. |
| any active state | 401/403 | `permission_required` | Stop reads/SSE/retries; retain cached metrics. |
| any active state | filtered SSE rejected | `history_only` | Never fall back to unfiltered events. |
| any | service stop | `stopped` | Abort readers and close SQLite. |

`catching_up` is not a synonym for partial history, a running backfill, an empty database, or lack of a new assistant event.

## 8. Error handling

| Condition | Required behavior |
|---|---|
| Wrapped/bare detail has missing or mismatched ID | Fail with `INVALID_RESPONSE`; do not create a session or treat it as empty. |
| Session page has non-array `data` | Fail with `INVALID_RESPONSE`; do not report zero sessions. |
| Selected session 404 | Job fails `NOT_FOUND`; panel says the chat is unavailable. Keep the current ID visible only as an unknown/error state, not as indexed data. |
| Ancestor 404 | Stop ancestor traversal; own may continue, tree pauses incomplete with `PARENT_UNAVAILABLE`. Keep the selected row and real parent ID. |
| Parent cycle / depth over 64 | Stop traversal; own may continue, tree pauses incomplete with `PARENT_CYCLE`/`DEPTH_LIMIT`. Keep committed rows and tree history partial. |
| 401/403 | Block all reads, stop SSE/retries, set `permission_required`, fail the job `PERMISSION_REQUIRED`. |
| 413/8 MB transfer cap | Apply the monotonic ladder; at limit 1 fail `CAP_EXCEEDED`, retain committed pages, and leave history partial. |
| Network/inactivity/invalid JSON | Fail the job with the allowlisted transport class; retain committed pages and cursor for manual retry. |
| Malformed detail/page/item | Fail `INVALID_RESPONSE` before any commit, cursor advance, or completeness update. |
| Cursor cycle | Keep committed rows, leave history partial, fail/pause with `CURSOR_CYCLE`; never mark complete. |
| Unstable full tail, changed descendant set, or nonempty dirty queue at completion | Pause, keep history partial, expose resumable job state; never mark full complete. |
| Generation changed after an await | Discard the whole pending batch; no stale session, step, coverage, job completion, or emit. Use `STALE_BATCH`/`SOURCE_ROTATED` as appropriate. |
| Backfill failure unrelated to permission | Do not change global capture state; show the failed job and preserve cached metrics. |

## 9. Privacy, source, cursor, and performance constraints

### Privacy

- Persist only IDs, parent/project IDs, timestamps, archive/delete flags, numeric metrics, compact error classes, and job progress.
- Do not persist session titles, prompts, assistant/reasoning text, tool inputs/outputs, file contents, raw events, raw responses, or raw error messages.
- The current-session pointer contains only a session ID and is source-namespaced.
- Real-host smoke output must not print tokens, titles, transcripts, credentials, full URLs, or raw bodies.

### Source and cursor safety

- Capture the source generation before every upstream await and check it after the await and immediately before every write/emit.
- Never resume an old-source job under a new source. Rotation retires old jobs and leaves old rows/chains intact.
- Full pagination remains: first page `order=desc&limit=N`; continuations `cursor.next&limit=N` without `order`; never `cursor.previous`.
- Session-list continuations preserve `parentID` and omit `order`.
- Recent mode deliberately stores no continuation cursor. Full and recent chains remain independent.
- Do not change token, cache, latency, TPS, tool-union, retry/failure, turn, cost, or reconciliation formulas.

### Performance

- Preserve the existing two-slot upstream semaphore, 8,000,000-byte transfer cap, 20-second inactivity limit, bounded queues, and 100 ms page yield.
- Automatic recent adds at most one successful message page for one own session; no descendant-list calls and no full scan.
- Hard-cap `backfillJobs` at 10 with `backfillJobsOverflowCount`, and keep panel pages below 64 KiB.
- Do not add idle polling. Panel job polling is local, bounded to one visible job, and stops at terminal state.
- Preserve existing budget accounting: idle CPU fraction 0.002, live CPU fraction 0.01, backfill CPU fraction 0.1, target RSS 64 MiB, cached p95 250 ms, cold p95 1000 ms, event-to-final p95 2000 ms. Prior passing results remain accounted for; live RSS remains the documented `accepted-deviation`, must not worsen, and is not a new RB-08 pass.

## 10. Acceptance criteria

1. **Fail-closed response compatibility:** Wrapped 2.8 and bare 2.7.3 details normalize; wrapped detail with malformed/mismatched `data` never falls back to the top level; pages reject bad envelopes/cursors/items before commit or cursor advancement. Message lists, newest tails, resync tails, and fallback pages all use the validator while retaining `{ data, cursor }` semantics.
2. **Canonical current-first sessions page:** `SessionListItem` exposes nullable metrics/state plus parent/project/activity/current fields. A `limit=1` page containing only an undiscovered current child returns a cursor anchored to that synthetic ID; the continuation returns the first root/orphan without repeating/dropping current. Null values render as **Unknown** in the panel.
3. **Discovery and ancestor errors:** Own discovery persists selected + ancestors with zero descendant-list calls. Tree discovery finds root/children/grandchildren through cursor pages. Selected 404 fails `NOT_FOUND`; ancestor 404, parent cycle, and ancestor/BFS depth-limit cases retain committed rows and produce the specified own/tree outcomes and error classes.
4. **Exact readiness and clear/reconnect:** The exact readiness expression is tested. Only initial/reconnect resync can clear resync state; backfill/reconcile/discovery/live commits cannot. Heartbeat-only startup reaches `live`; reconnect emits `catching_up` when resync starts; clear reruns source resolution/startup resync. SSE 401/403, filter 400, 404/405/501, 429/5xx, and network cases follow the required state handling.
5. **Bounded auto recent and cap ladder:** First panel open creates/resumes one own/recent page; repeated same-session snapshots do not duplicate it. Configured limits exercise 100→50→10→1, with limit-1 failure `CAP_EXCEEDED` and partial history. The completed recent predicate gates automatic no-ops.
6. **Runner lane and supersession:** A source/session/scope lane serializes work. Automatic paused recent resumes; automatic failed recent creates new; recent returns queued/running/paused full unchanged. An in-flight full request invalidates the recent token, pauses it `SUPERSEDED_BY_FULL`, and starts full only after recent releases the lane. No post-invalidation page/cursor write occurs.
7. **Manual jobs, completion, and visibility:** Load chat metrics/Load recent/Backfill full validate requests and return the exact normalized envelope. Paused jobs resume with original `startedAt` and counters; new jobs zero counters; full chains survive retries. Full completion requires empty dirty queue plus newest-tail/tree validation even when page walking is skipped. Status returns at most 10 active-first jobs with deterministic ordering/overflow. Panel prefers the latest relevant POST job, ignores stale responses, polls only while queued/running, stops on all required conditions, refreshes once, and renders only static allowlisted error labels. `currentSession` and `currentSessionId` remain distinct.
8. **Real-host smoke:** On fresh isolated 2.8 and 2.7.3 host profiles/data directories, the smoke selects a chat through `onReady`, observes current-first listing, completes one recent page, queries `GET /v1/session/:id/steps?scope=own&limit=20`, and verifies assistant rows plus an available token/cost metric. It never clears user data.
9. **Regression and performance accounting:** Privacy canaries, source isolation, cursor binding, metric formulas, request validation, migration/index ordering, archive dialects, typecheck, build, regenerated artifacts, and manifest/install checks pass. The existing performance harness completes and prior passing budget results are accounted for; live RSS remains `accepted-deviation`, and this fix does not claim a new RB-08 pass.

## 11. Test plan

### Unit and contract tests

- **Decoder matrix:** 2.8 wrapped and 2.7.3 bare session/message details; wrapped `data` that is primitive/array/missing ID/mismatched ID; valid top-level ID beside invalid `data` (must not fall back); bare payload with a `data` property (must use wrapped rules).
- **Page validator:** non-object envelope, missing/non-array `data`, missing/non-object `cursor`, missing/invalid `next`, invalid `previous`, empty-string item IDs, malformed session rows, and malformed bare/`info.id` message rows. Assert no cursor advancement or completeness update on rejection.
- **Message call-site coverage:** recent/full backfill, newest-tail validation, resync tail, and each fallback page all invoke the validator and still consume `{ data, cursor }`.
- **Archive dialects:** floor `archived:boolean` and 2.8 `time.archived` timestamp map to the same internal flag; absent archive data is false/unknown as appropriate and never changes activity.
- **Readiness:** truth-table tests for the exact expression; stale source-resolution generation; heartbeat-only startup; reconnect source revalidation/resync start; failed resync; permission/history-only; attempts by backfill/reconcile/discovery/live commits to clear resync state; clear rerunning resolution/resync.
- **SSE statuses:** 401/403, initial/fallback filter 400, 404/405/501, 429, 5xx, and network failure produce the specified modes without an unfiltered subscription.
- **Backfill validation:** missing/invalid scope or mode, invalid trigger, and `panel-open` with tree/full return HTTP 400 `INVALID_REQUEST`; POST and GET job use identical DTO mapping.
- **Persistence:** migration backfills legacy `started_at`/terminal `finished_at`; source-aware indexes and `updated_at DESC, job_id DESC` ordering are deterministic; unknown errors map into the allowlist.
- **Cap/completion helpers:** configured 100 walks 100→50→10→1; completed recent requires every predicate field; full completion rejects a nonempty dirty queue.

### Hermetic integration tests

- **Canonical sessions page:** an undiscovered current child plus roots/orphans; `limit=1` returns synthetic current and a cursor anchored to its ID; continuation returns the first root/orphan exactly once. Null DTO fields survive serialization.
- **Discovery dialects and scope:** wrapped 2.8 and bare 2.7.3 selected/root details; own scope makes zero descendant-list calls; tree scope follows multiple `parentID` cursor pages and enforces BFS depth 64.
- **Ancestor failures:** selected 404 creates no row and fails `NOT_FOUND`; ancestor 404 lets own continue but pauses tree `PARENT_UNAVAILABLE`; parent cycle and depth limit produce `PARENT_CYCLE`/`DEPTH_LIMIT`; committed rows remain and tree history is partial.
- **Malformed pages:** a bad item on a session/message page fails before session/metric writes, cursor advancement, or full/recent completion.
- **Runner lane:** identical source/session/scope work is serialized while another scope or source namespace with reused IDs may proceed. Automatic paused recent resumes; automatic failed recent creates new; recent returns queued/running/paused full unchanged.
- **In-flight supersession:** hold a recent page response, POST full, assert recent becomes `paused/SUPERSEDED_BY_FULL`, release the response, and prove no recent commit/cursor advance occurs and full starts only after lane release.
- **Progress/chain semantics:** new jobs zero counters; resumed jobs preserve original `startedAt`, pages, and session counts; explicit recent resets only the recent chain; failed full retry retains the full cursor; completed automatic recent is a same-job no-op only for the current generation.
- **Recent bounds/caps:** a non-null `cursor.next` still yields exactly one successful recent page; configured limits exercise the full cap ladder; limit-1 failure retains partial data and reports `CAP_EXCEEDED`.
- **Full validation:** complete chains still perform newest-tail and tree validation; a nonempty dirty queue, unstable tail, or changed descendant set prevents completion.
- **Job projections:** status returns exactly 10 active-first jobs when more exist, reports overflow, and uses deterministic tie ordering; summary selects active/latest job for the requested session/scope.

### Panel tests

- `onReady` is selection authority even when `/api/session/active` contains another busy session; the service may treat active as a hint but must not set the current-session pointer from it, and the panel must not infer selection from it.
- First host session sends one own/recent `panel-open`; same-session theme/locale snapshots send none; a genuine host switch selects/announces the new chat; clear re-announces the preserved current session.
- The current child is shown first/currently before discovery, and `limit=1` continuation does not duplicate it.
- Multiple POST responses arriving out of order: the latest relevant request sequence/session/scope job wins and is preferred for polling.
- Polling renders running progress, completed-but-partial, paused, and failed states; stops on completed/failed/paused, selection change, clear, teardown, and `document.hidden`; refreshes once on stop; ignores stale responses.
- Null `indexedSteps`, `historyComplete`, `archived`, and `deleted` render as **Unknown**.
- Every allowlisted `errorClass` renders its static label; unknown classes render the generic label; fixture canaries/upstream messages never appear.

### Real-host smoke

Add `scripts/smoke-real-host.mjs` and a `smoke:real-host` package script. Do not add it to default CI.

- Create or require a **fresh isolated host profile and extension service data directory** for each run. Never point the smoke at a user profile, reuse user metric data, or call `/v1/data/clear`.
- Install the regenerated extension artifacts into that isolated profile and run the real 2.8 or 2.7.3 host.
- Select the current chat through the host so `onReady` supplies it. Choose a chat whose newest automatic page already contains an assistant message; otherwise create/use a deterministic fixture chat in the isolated host. `/api/session/active` may confirm busy state but must not choose the chat.
- Inputs are `OPENCHAMBER_REAL_SERVICE_URL`, `OPENCHAMBER_REAL_SERVICE_TOKEN`, `OPENCHAMBER_REAL_SESSION_ID`, and `OPENCHAMBER_REAL_HOST_VERSION`.
- Read status, POST own/recent `panel-open`, immediately verify current-first `/v1/sessions`, then poll the job with a bounded timeout. Require recent/own completion and `pagesCommitted===1`.
- Verify the summary has `indexedSteps>0` and a non-null token/cost measure, then call exactly `GET /v1/session/:id/steps?scope=own&limit=20` and require at least one assistant step row.
- Repeat the automatic POST and require the same job ID with no additional page.
- On failure, print only a static failure label and HTTP/job status. Never print response bodies, URLs, tokens, titles, transcripts, or content.

Run once on 2.8 and once on 2.7.3. Fake/fixture suites remain mandatory and hermetic; the real-host smoke is release evidence, not a substitute.

### Existing regression harness

Run typecheck, unit/contract/integration/panel/privacy suites, build, regenerated-artifact verification, manifest/install smoke, and the existing performance harness. Account for prior passing budget results; live RSS remains the documented `accepted-deviation`, not a new RB-08 pass.

## 12. Suggested one-pass implementation order

1. Add fail-closed response decoders and switch every session/message detail, list, tail, resync, and fallback call site; keep validated message-list envelopes unchanged.
2. Update shared contracts; add source-scoped current-session metadata, canonical session listing, schema migration/indexes, and normalized job projections.
3. Make discovery scope-aware and implement ancestor-error outcomes, the shared runner lane/run tokens, one-page recent chains, cap ladder, trigger validation, and per-page progress.
4. Implement exact readiness, resync ownership, SSE status handling, and clear/reconnect startup-resync sequencing.
5. Wire panel-open auto recent, manual controls, latest-job polling/rendering, and static error labels.
6. Add hermetic tests and the isolated opt-in real-host smoke/package script; regenerate `panel/main.js`, `panel/main.css` if changed, and `service/main.js`; then run typecheck, all test suites, build/artifact verification, manifest/install checks, and the existing performance harness.

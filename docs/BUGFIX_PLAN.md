# Bug-fix implementation plan v2.1: current-chat discovery, readiness, and backfill jobs

- **Status:** plan only. This document does not change code, tests, raw evidence, gates or decisions.
- **Source of truth:** `docs/BUGFIX_SPEC.md` (accepted, implementation-ready). Where this plan details punctuation, the spec governs.
- **Scope:** one focused worker pass over existing `src/service`, `src/shared`, `src/panel`, `scripts`, `package.json`, and tests. No upstream route, SDK floor, write/prompt/plugin, delta subscription, transcript/content persistence, layout redesign, metric formula, or performance-budget change.
- **Gate context:** RB-08 remains the owner-accepted `accepted-deviation` (`docs/RELEASE_DECISION.md`). No new release pass and no new "no-worsen" claim are made by this work. RB-07 stays `pass`. No commit or push.

## 1. Change map (exact files)

| File | Change |
|---|---|
| `src/service/decode.ts` (**new**) | `decodeSessionDetail`, `decodeSessionPage`, `decodeMessageDetail`, `decodeMessagePage`; explicit plain-object prototype check; allowlisted ID/cursor validation; throws `OpenCodeError('INVALID_RESPONSE')`. |
| `src/service/source-resolution.ts` (**new**) | **One reusable generation-checked source-resolution/startup-resync routine** used by startup, confirmed clear, and reconnect (§4). |
| `src/shared/cursors.ts` | Include `sourceGeneration` in every opaque cursor binding (§2 of blockers); expose a single binding helper used by `api.cursorBinding`. |
| `src/service/schemas.ts` | Keep `normalizeSession`/`normalizeMessage` transport-agnostic; add `time.archived` finite-timestamp handling beside floor `archived: boolean` (~142-160); never map `time.updated` to activity/archive. |
| `src/service/opencode.ts` | Single exported `normalizeErrorClass()` / allowlist helper: `EMPTY_RESPONSE→INVALID_RESPONSE`, `REQUEST_FAILED→SOURCE_UNAVAILABLE`, unknown→`BACKFILL_FAILED`; keep `get()` raw, two-slot semaphore, 8 MB cap, 20 s inactivity, 100 ms yield untouched. |
| `src/service/main.ts` | Replace inline resolution/resync block (101-179) with calls to `source-resolution.ts`; startup, clear and reconnect all use the same routine; no direct `completeInitialResync()` shortcut. |
| `src/service/source.ts` | Read/write source-namespaced current-session pointer `source_current_host_session:<sourceId>` (survives `clearAllMetrics()`'s `key NOT LIKE 'source_%'` wipe at store.ts:691); bump global revision on pointer change. |
| `src/service/store.ts` | Extend `saveJob` (609-616); bounded current-source job queries + `getJobsForSession`; preserve current-session meta on clear (684-695); chain helpers for recent predicate and full-cap cursor retention; normalize `jobs.error_class` on read. |
| `src/service/migrate.ts` | `SCHEMA_VERSION` 6→7; five new `jobs` columns, legacy backfills (including legacy `error_class` through the allowlist), two source-aware indexes; preserve WAL/`synchronous=NORMAL`, checkpoint and earlier migrations. |
| `src/service/backfill.ts` | Full rework: scope-aware discovery, ancestor/BFS error classes, runner lane + run tokens, one-page recent, monotonic cap ladder with limit-1 full-chain persistence, supersession, predicates, per-page progress, job DTO mapping, chain retention rules. |
| `src/service/live.ts` | Exact readiness expression (112) and `emitState()` (216-222); `sourceResolutionGeneration` resets (180-233); reconnect invokes `source-resolution.ts`; decoders at 423, 545, 771, 789; SSE statuses; resync-only ownership. |
| `src/service/reconcile.ts` | `decodeSessionDetail` at line 31; never completes resync; error class through allowlist. |
| `src/service/api.ts` | POST validation (scope/mode/trigger), 400 `INVALID_REQUEST`, pointer write for `panel-open`, 202 envelope; canonical current-first `/v1/sessions` (586-595); status job projection/overflow (~565-580); summary `backfillJob`; nullable `SessionListItem` mapper (~59-65); `cursorBinding` uses `src/shared/cursors.ts`. |
| `src/shared/contracts.ts` | `BackfillTrigger`; extend `BackfillRequest`, `JobDTO`, `SessionListItem` (nullable + `isCurrent`), `StatusDTO.currentSessionId/backfillJobs/backfillJobsOverflowCount`, `SummaryDTO.backfillJob`. |
| `src/panel/main.ts` | `panel-open` POST on genuine host-session change (230-249); request-sequence job tracking; bounded polling; refresh-on-stop; clear re-announce; no duplicate on theme/locale snapshots. |
| `src/panel/history.ts` | Job progress, static error-class label map, `Unknown` for null metrics/archive/deleted (~74-109); completed-recent partial-history text. |
| `src/panel/summary.ts` / `src/panel/ui.ts` / `src/panel/styles.css` | Only if needed for job/status/nullable rendering; no layout redesign. |
| `scripts/smoke-real-host.mjs` (**new**) | Opt-in isolated real-host smoke with fail-closed isolation/selection proof (§9). |
| `package.json` | Add `"smoke:real-host": "node scripts/smoke-real-host.mjs"` (not in `check`). |
| Tests (**new** + **existing updated**) | New files in §8; explicit existing-test updates in §8.1; preserve all source-isolation, no-mutation, privacy and pagination assertions. |
| Generated artifacts | Rebuild `panel/main.js`, `panel/main.css` (if changed), `service/main.js`, `dist/extension` via `npm run build`; never hand-edit generated files. |

## 2. Response decoding boundary and all call sites

### 2.1 Boundary and plain-object rule
`OpenCodeClient.get()` stays a raw JSON transport (`opencode.ts:98-104,106-179`); no global `data` unwrap. Decoders live in `src/service/decode.ts`.

**Plain object check is explicit:** `value !== null && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)`. Class instances, `Date`, `Map`, arrays and primitives are rejected with `INVALID_RESPONSE`.

- `decodeSessionDetail(payload, expectedId)`: if own `data` exists it must be a plain object with non-empty string `id === expectedId`; never fall back to top-level `id` when `data` is present. Bare form only when `data` is absent and payload itself is a plain object with matching `id`.
- `decodeSessionPage(payload)`: plain-object envelope, `data` array, `cursor` plain object with `next: string|null`, optional `previous: string|null`, every item plain object with non-empty `id`. Reject whole page before any commit/cursor/completeness update.
- `decodeMessageDetail(payload, expectedId)`: accepts **only** `{ data: Message.Info }` (plain object, `data` plain object with non-empty top-level `id === expectedId`) or bare `Message.Info` with a non-empty **top-level** `id === expectedId`. It must **not** accept `info.id` as a substitute — that alias is valid only for page rows.
- `decodeMessagePage(payload)`: validated `{ data, cursor }` unchanged envelope; row IDs may be `row.id` or the floor wrapper `row.info.id`; empty-string IDs invalid.
- Decode only allowlisted identity/metric fields; never retain or log raw payload, title, text, reasoning, tool content, URLs or error bodies. `normalizeSession`/`normalizeMessage` receive only decoded bare objects/rows.

### 2.2 All ten `client.get` call sites
| Site | Route/use | Decoder |
|---|---|---|
| `backfill.ts:373` | `discover()` session detail | `decodeSessionDetail(value, current)` |
| `backfill.ts:395` | descendant `parentID` page | `decodeSessionPage` (preserve `parentID`, omit `order` with cursor) |
| `backfill.ts:218` | recent/full message page | `decodeMessagePage` |
| `backfill.ts:299` | full newest-tail validation | `decodeMessagePage` |
| `reconcile.ts:31` | session detail refresh | `decodeSessionDetail` |
| `live.ts:423` | reconnect/resync tail | `decodeMessagePage` |
| `live.ts:545` | lifecycle session detail | `decodeSessionDetail` |
| `live.ts:771` | final-message detail | `decodeMessageDetail` |
| `live.ts:789` | final-message list fallback page | `decodeMessagePage` |
| `main.ts:143` | startup root page / source resolution | `decodeSessionPage` (through §4 routine) |

No `cursor.previous` anywhere; message code keeps `{ data, cursor }`.

### 2.3 Cursor-revision blocker
Add `src/shared/cursors.ts` and move/expose the binding helper there: every opaque cursor binding includes `sourceGeneration: String(ctx.source.generationValue)` (plus existing `revision`, `settings`, `kind`, `scope`, `filter`, `sort`). A confirmed clear bumps the source generation (`source.bump()`), so **a pre-clear cursor cannot resume after clear** even though `aggregate:global` is reset. Do not rely on preserving the global revision across clear. Add `test/unit/cursor-invalidation.test.ts` cases for this.

## 3. Current chat, canonical listing, nullable DTO

1. `POST /v1/session/:id/backfill` with `trigger:'panel-open'` writes `source_current_host_session:<sourceId>` **synchronously before** the job response; never infer from `/api/session/active` or newest root. Pointer change bumps `aggregate('global')`; manual historical backfill does not change it.
2. `GET /v1/sessions`: build one canonical ordered list first — current snapshot or synthetic placeholder (known ID, `null` for parent/project/activity/indexed/history/archive/delete), then roots + known orphans excluding current — then apply cursor/limit. Anchor on the last returned canonical ID including the synthetic current item, so `limit=1` yields a usable cursor whose continuation starts at the first root/orphan.
3. `SessionListItem`: nullable `parentId/projectId/activityAt/indexedSteps/historyComplete/archived/deleted` plus `isCurrent`; panel renders null as **Unknown**, never zero/false/partial.
4. Discovery persists selected session first, then follows `parentID` to the highest ancestor with `visited`, ID match, depth 64, and `NOT_FOUND`/`PARENT_UNAVAILABLE`/`PARENT_CYCLE`/`DEPTH_LIMIT` outcomes. `scope=own` → zero descendant-list calls; `scope=tree` → BFS `parentID` pages, `parentID` on continuations, no `order`, visited + depth 64. All writes generation-checked. Existing discovery tests must pass `scope:'tree'`.

## 4. One reusable source-resolution/startup-resync routine

Create `src/service/source-resolution.ts` exporting a single routine, e.g. `resolveSourceAndResync(ctx)` where `ctx` carries `{ client, store, source, live, backfill, reconcile, setCaptureState }`.

**Contract (same for all three callers):**
1. Capture `generation = source.capture()`; set capture state `resolving_source`; ensure stream is started/paused as needed (`live.pauseFrames()`, and `live.restartForSourceRotation()` when a rotation is detected).
2. Fetch `/api/session?parentID=null&order=desc&limit=100` and run `decodeSessionPage`; reject malformed pages with `INVALID_RESPONSE` and no source mutation.
3. Re-check `source.isValid(generation)` **after the await**; discard rotated results. Register/rotate stable source with decoded IDs/project IDs; on rotation retire old jobs/chains (`backfill.cancelAll()`, `reconcile.stop()`) and restart the stream under the new namespace.
4. Set `live.sourceResolutionGeneration` **only after** successful current-generation resolution; record `lastResyncAt`; then call `live.completeInitialResync()` and `live.resumeFrames()`.
5. The routine returns a typed outcome to its caller; it does **not** unilaterally map every non-permission failure to `history_only`. Failure handling is **caller-specific** (below). Never signal `live` directly; only a successful current-generation resolution may set `sourceResolutionGeneration` and complete resync.

**Failure handling by caller (not a blanket fallback):**
- **Permission (401/403), all callers:** `source.blockReads()`, `permission_required`, stop stream and retries; retain cached metrics.
- **Unsupported event route / filter refusal (404/405/501, or filtered 400 after the existing fallback), all callers:** `history_only`, never subscribe unfiltered; cached metrics stay visible.
- **Startup and confirmed clear:** malformed/`INVALID_RESPONSE`, non-permission source errors, and local/storage failures surface as a **local/source failure** state (and an error response where the route allows it) — never `history_only` by default and never falsely `live`. Startup keeps `/health` semantics honest; clear leaves capture state in `resolving_source`/source-failure until a successful re-resolution, with no direct completion shortcut.
- **Reconnect:** transient network failure, 429 and 5xx schedule the existing reconnect backoff and remain `reconnecting`/`catching_up`; only the unsupported-route/filter rule above may produce `history_only`.

**Callers:** startup (`main.ts` after bind/storage), confirmed clear (`api.ts` `/v1/data/clear` after preserving source/current-session meta and resetting transient state), reconnect (`live.ts` before completing reconnect resync). **No caller may call `completeInitialResync()` as a shortcut**; all go through this routine.

Readiness (unchanged spec expression):

```
running && sourceResolutionGeneration === source.capture() && streamReady
&& resyncComplete && resyncRequired.size === 0 && !source.readBlocked && !historyOnly
```

Remove `firstCommitSeen` from `readyForLive` (112) and `emitState()` (220). Only initial/reconnect resync may set `resyncComplete` or clear `resyncRequired`; ordinary dirty processing clears `dirty` only. SSE: 401/403 `permission_required`; filter 400 → fallback then `history_only`; 404/405/501 → `history_only`; 429/5xx/network → reconnect backoff in live mode; never unfiltered. Backfill/reconcile/discovery/live commits never change capture state.

## 5. Backfill runner lane, jobs, completion

- One lane per `(sourceId, sessionId, scope)`; unforgeable in-memory run token per attempt; recheck token/cancel after **every await** and before every write/chain/job/emit; invalidated runner writes nothing. Queue full behind recent in the same lane; startup resume uses the same rules and never double-runs a key.
- Spec §5.4 request table verbatim: recent leaves queued/running/paused full unchanged; automatic paused recent resumes; automatic failed recent creates new; completed-recent predicate returns a no-op; full supersedes in-flight recent (`paused/SUPERSEDED_BY_FULL`, token invalidated, no post-invalidation commit); `resumed:true` = reused job, `resumed:false` = new.
- New jobs zero `pagesCommitted/sessionsTotal/sessionsCompleted/startedAt`; resumed preserve originals; `startedAt` set once on first run, `finishedAt` on completed/failed, absent on paused. Save `pagesCommitted` per successful page, `sessionsTotal` after discovery; increment `sessionsCompleted` only after a member finishes on a valid generation.
- `recent` = exactly one successful newest page per member (`order=desc&limit=N`, no `cursor.next`); automatic `N = clamp(min(settings.backfillLimit,50),1,100)`, `scope=own`; manual 1-100. Monotonic ladder `initial→50→10→1`; at limit 1 fail `CAP_EXCEEDED`, keep committed rows and partial history; failed attempts do not increment pages. Persist `chain_id=messages:recent`, `cursor=null`, `complete=1`, filters `recentOnePage:true`, `sourceGeneration`, `order`, `limit`, `headIds`. Completed-recent predicate = completed latest job + chain `cursor=null & complete=1` + filters declaring `recentOnePage` and current generation.
- **Recent chain retention (blocker 4):** a recent chain is retained **only** when the completed-recent predicate holds. A failed recent attempt, a superseded recent run, or a new recent attempt after terminal work **invalidates/resets the recent chain to the newest head**; committed step rows and job counters (`pagesCommitted`, `sessionsCompleted`) are never rolled back. The full chain is independent and is never deleted by recent work (including cap ladder and supersession). Add explicit tests.
- `full`: follow `cursor.next&limit` without `order`; tail reconcile; re-run tree discovery. Complete only when all member full chains/history complete, tail and tree validate, token/generation current, and dirty queue empty; complete chains still validate tail/tree. Nonempty dirty/tail instability/changed descendants → paused/incomplete, partial history.
- **Full cap limit=1 failure (warning):** at `limit=1` with a size failure, fail `CAP_EXCEEDED`, retain committed rows and **persist the last valid full cursor** in `messages:full` with `complete=false` and filters recording `capExceeded:true`, `limit:1`, `sourceGeneration`; history stays partial. Do not reset the full chain to the head — resetting would re-walk and duplicate commits. A manual full retry resumes from that retained cursor (or reconstructs head from `headIds` if the cursor was invalidated by generation change) and must not duplicate committed pages. Test failed-full retry explicitly.
- Normalize legacy `jobs.error_class` at migration **and** on read through `normalizeErrorClass()`; persist only the spec allowlist; never raw text.

## 6. API, status, panel

- `POST /v1/session/:id/backfill`: require `scope`/`mode`; `trigger` optional `panel-open|manual` default `manual`, `panel-open` valid only with `own/recent`; invalid → 400 `INVALID_REQUEST`; valid → 202 `{ ok:true, data:{ jobId, resumed, job: JobDTO } }`. `GET /v1/jobs/:id` uses the identical mapper (exact `JobDTO` fields in all mocks).
- `GET /v1/status`: at most 10 current-source jobs, active/resumable (`queued/running/paused`) first then terminal, `updated_at DESC, job_id DESC`; `backfillJobsOverflowCount = max(0, total-10)`. Summary exposes active-or-latest job for selected session/scope. `currentSessionId` (host selection) ≠ `JobDTO.currentSession` (member in progress).
- Panel: one own/recent `panel-open` POST on genuine host-session change (not theme/locale snapshots), and **no additional automatic backfill after that initial request** (panel test assertion). After confirmed clear, re-announce preserved current session. Track latest relevant POST job by request sequence + session/scope, prefer over status/summary projections, ignore stale/out-of-order. Poll `GET /v1/jobs/:id` ~750-1000 ms only while queued/running; stop on completed/failed/paused, selection change, clear, teardown, `document.hidden`; refresh sessions+summary once on stop; visibility may resume. Polling alone triggers no upstream reads. Static `errorClass` label allowlist, unknown → generic; no messages/bodies/content. Pages <64 KiB; no idle polling.

## 7. SQLite migration, indexes, clear, error allowlist

- `migrate.ts`: `SCHEMA_VERSION=7`; add `jobs.trigger TEXT NOT NULL DEFAULT 'manual'`, `sessions_total INTEGER NOT NULL DEFAULT 0`, `sessions_completed INTEGER NOT NULL DEFAULT 0`, `started_at INTEGER NOT NULL DEFAULT 0`, `finished_at INTEGER`. Legacy `started_at=0` copies `updated_at`; terminal rows get `finished_at=updated_at`; paused keep NULL. **Normalize all legacy `jobs.error_class` through `normalizeErrorClass()` during migration and again on read.**
- Indexes `(source_id, session_id, scope, updated_at DESC, job_id DESC)` and `(source_id, state, updated_at DESC, job_id DESC)`; deterministic tie-breaking in all latest-job queries.
- `clearAllMetrics()` preserves source identity and current-session pointer; active runners retired first; transient state reset; no direct resync completion; source generation bumped so pre-clear cursors die (§2.3).
- Error allowlist centralized in `opencode.ts`; migration/read normalization; no raw error strings stored/displayed.

## 8. New tests and explicit existing-test updates

### 8.1 New test files
- `test/unit/decode.test.ts`: wrapped/bare detail matrix; mismatched/primitive/array/missing `data`; valid top-level `id` beside invalid `data` (no fallback); bare payload with `data` property; **class instances/Date/Map rejected by explicit prototype check**; page envelope/cursor/item failures; `decodeMessageDetail` rejecting `info.id`-only bodies; `decodeMessagePage` accepting `info.id` rows; no commit/cursor/completeness on rejection.
- `test/unit/readiness.test.ts`: exact truth table; stale `sourceResolutionGeneration`; heartbeat-only startup; **one resolution routine used by startup/clear/reconnect with no `completeInitialResync()` shortcut**; reconnect source revalidation; failed resync; permission/history-only; backfill/reconcile/discovery/live commits cannot clear resync state.
- `test/unit/backfill-rules.test.ts`: cap ladder 100→50→10→1; **full limit-1 failure retains last valid full cursor and failed-full retry resumes without duplicate commits**; completed-recent predicate fields; **recent chain retained only on completed predicate; failed/superseded resets chain while rows/job counters persist; full chain independent**; dirty-queue completion rejection; error-class mapping.
- `test/integration/current-chat.test.ts`: canonical current-first `limit=1` continuation; wrapped/bare details; own zero descendant calls; tree cursor pages with `scope:'tree'`; selected 404/ancestor 404/cycle/depth outcomes; malformed page no-write.
- `test/integration/runner-lane.test.ts`: lane serialization; other source/scope independence; supersession with held response; resume counters; chain-retention rules; status 10-job cap/overflow; **pre-clear cursor cannot resume after clear**.
- `test/panel/job-state.test.ts`: `onReady` authority; one `panel-open`; **no additional backfill after initial automatic request**; no duplicate on snapshots; host switch; clear re-announce; stale POST ordering; polling lifecycle; null→Unknown; static error labels/no canaries.

### 8.2 Existing tests to update (preserve all existing assertions)
- `test/integration/review-pass4-6.test.ts:147-182`: update the existing readiness assertions to the **new truth table — remove the first-commit requirement** (a heartbeat-only stream with current-generation resolution + completed resync must reach `live`); add cases for stale `sourceResolutionGeneration`, resync-state ownership, and the caller-specific failure outcomes above. Keep the existing partial-step/migration/source-isolation/no-mutation assertions intact.
- Cursor binding fixtures/types for `sourceGeneration`: update `test/unit/cursors.test.ts:4` (binding object used by `decodeCursor`/`encodeCursor` tests), `test/unit/api-pages.test.ts:40-42` (expected binding passed to `decodeCursor` in the sessions-page test), and `test/unit/stage5-dto.test.ts:137-140` (breakdown cursor binding fixture). All three must include `sourceGeneration` from `ctx.source.generationValue` so binding equality/invalidation tests reflect the new `src/shared/cursors.ts` contract.
- `test/panel/ux.test.ts` and `test/panel/stage5-ux.test.ts`: adapt to nullable `SessionListItem`/`StatusDTO`/`SummaryDTO` mocks, add the "no second automatic backfill" assertion, job rendering; keep a11y/360-px/scope/pagination assertions.
- `test/unit/cursor-invalidation.test.ts`: add generation-in-binding, pre-clear cursor rejection after clear, pointer-change global revision cases; keep all existing cursor binding/invalidation tests.
- All typed `SummaryDTO` fixtures across unit/panel/integration tests must gain `backfillJob: null` (or a typed `JobDTO`) so typecheck stays green.
- All POST `/backfill` mocks must return the exact `JobDTO` shape (including `trigger`, `sessionsTotal`, `sessionsCompleted`, `startedAt`, `finishedAt`).
- Discovery tests (new and existing) must pass `scope:'tree'` where a tree walk is expected.
- Keep `test/privacy/canaries.test.ts` covering the new DTO/meta surfaces; keep source-isolation, no-mutation, pagination and route-read assertions unchanged.

## 9. Isolated real-host smoke (opt-in)

`scripts/smoke-real-host.mjs` + `package.json` script `smoke:real-host`; **not** in `check` or default CI.

- Use either (a) an **operator-provisioned isolated host + service** whose fresh profile and service data dir are verifiable (paths supplied by the operator, not guessed), together with `onReady` selection evidence; or (b) explicit host-launch/profile/data inputs supplied by the operator. **Fail closed** if isolation or current-chat selection is unproven. Never guess a user path, never reuse a user profile/data dir, never call `/v1/data/clear`.
- Required inputs: `OPENCHAMBER_REAL_SERVICE_URL`, `OPENCHAMBER_REAL_SERVICE_TOKEN`, `OPENCHAMBER_REAL_SESSION_ID`, `OPENCHAMBER_REAL_HOST_VERSION`, plus the operator-supplied isolation inputs and `onReady` evidence.
- Verify: status 200 → POST own/recent `panel-open` → current-first `/v1/sessions` → bounded job poll requiring recent/own completion and `pagesCommitted===1` → summary `indexedSteps>0` and non-null token/cost → exactly `GET /v1/session/:id/steps?scope=own&limit=20` with ≥1 assistant row → repeat POST, same job ID, no extra page.
- Print only static labels and HTTP/job status; never bodies, URLs, tokens, titles, transcripts or content. Run once on 2.8 and once on 2.7.3 when an operator provides the isolated hosts.

## 10. Ordered task checklist (one pass)

1. [ ] `decode.ts` with explicit prototype check; switch all ten call sites (§2.2); `decodeMessageDetail` top-level `id` only.
2. [ ] `src/shared/cursors.ts` generation-in-binding; `cursorBinding` switch; clear bumps generation.
3. [ ] `source-resolution.ts` single routine; wire startup/clear/reconnect; remove direct completion shortcuts.
4. [ ] Archive dialect; source pointer helpers; canonical current-first listing + nullable DTO.
5. [ ] Migration v7 + indexes + legacy `error_class` normalization; `saveJob`/job queries; clear meta preservation.
6. [ ] `backfill.ts`: discovery guards, lane/tokens, recent one-page, cap ladder + full limit-1 cursor persistence, chain retention, supersession, predicates, progress.
7. [ ] API validation/202 envelope/status+summary job projections; panel `panel-open`, exactly-one trigger, job polling/rendering/static labels.
8. [ ] Add new tests (§8.1) and apply existing-test updates (§8.2) without dropping source-isolation/no-mutation/privacy/pagination assertions.
9. [ ] Add isolated opt-in smoke script + package script (§9) with fail-closed isolation proof.
10. [ ] Build/regenerate artifacts; run hermetic verification (§11); report acceptance mapping with RB-08 deviation unchanged and no new pass claim.

## 11. Test commands and acceptance mapping

```sh
npm run typecheck
npm test
npm run test:unit && npm run test:contract && npm run test:integration \
  && npm run test:panel && npm run test:privacy && npm run test:perf
npm run build && npm run verify:manifest && npm run smoke:install && npm run verify:artifacts
npm run check
# opt-in only, operator-provisioned isolated host (§9):
npm run smoke:real-host
```

**No exact `spike/perf-harness.mjs` rerun is required or authorized.** The owner decision (`docs/RELEASE_DECISION.md`) forbids further performance remediation/reruns. Run hermetic `test:perf` and account for the existing retained evidence only; do not claim a new RB-08 pass or a new "no-worsen" result.

Acceptance mapping (SPEC §10): AC-1 decoders/prototype → `decode.test.ts`; AC-2 canonical list/current-first → `current-chat.test.ts` + `cursor-invalidation.test.ts`; AC-3 discovery/ancestors → `current-chat.test.ts` (`scope:'tree'`); AC-4 one resolution routine/readiness/SSE → `readiness.test.ts` + `test/integration/review-pass4-6.test.ts:147-182` (new truth table, no first-commit gate) + `live-lifecycle.test.ts`; AC-5 recent/caps/full limit-1 → `backfill-rules.test.ts`; AC-6 runner/supersession/chain retention → `runner-lane.test.ts`; AC-7 jobs/visibility/exactly-one trigger → api/panel tests; AC-8 real-host smoke → `smoke-real-host.mjs`; AC-9 regression/accounting → commands above. RB-07 stays `pass`; RB-08 stays `accepted-deviation`; no new release validation is claimed.

## 12. Rollback and reinstall

- Source rollback: revert only this pass's files (§1). `spike/work/perf/raw-samples-*.json`, `docs/RELEASE_DECISION.md`, `TODO.md`, `FUTURE_SPEC.md`, this plan and all reports are not part of the functional rollback. If migration v7 was applied to an isolated test DB, discard that DB and recreate it; do not downgrade `user_version`.
- Rebuild: `npm run build` regenerates `panel/main.js`, `panel/main.css` (if changed), `service/main.js`, `dist/extension`; verify with `npm run verify:manifest`, `npm run smoke:install`, `npm run verify:artifacts`, then `npm run check`.
- Reinstall: use the host-managed extension install path with `dist/extension` in a **fresh isolated profile**; do not reuse a user profile/data dir, do not clear user metrics, and remove the previous isolated install before reinstalling. Keep loopback-only URLs and auth unchanged. If rollback is needed after smoke, delete only the operator-provisioned isolated profile/data dir.

## Plan v2.1 summary

Plan v2.1 retains all v2 blockers — (1) one generation-checked resolution/startup-resync routine shared by startup, clear and reconnect with no-shortcut tests; (2) `sourceGeneration` in every cursor binding plus a pre-clear-cursor test; (3) strict `decodeMessageDetail` with explicit plain-object prototype checks and class-instance rejection tests; (4) recent-chain retention only under the completed predicate with failed/superseded resets and independent full chains; (5) enumerated existing-test updates and exact DTO/POST mocks; (6) fail-closed, operator-provisioned isolation and `onReady` selection proof for the opt-in smoke; (7) no mandatory exact perf rerun, only hermetic `test:perf` and existing evidence accounting; plus the full limit-1 full-cursor persistence/retry and legacy `error_class` normalization warnings.

Final corrections in v2.1: (a) `test/integration/review-pass4-6.test.ts:147-182` is explicitly retargeted to the new readiness truth table with the first-commit requirement removed; (b) `test/unit/cursors.test.ts:4`, `test/unit/api-pages.test.ts:40-42` and `test/unit/stage5-dto.test.ts:137-140` are explicitly updated for `sourceGeneration` bindings; (c) resolution failure handling is caller-specific — startup/clear surface local/source failure without falsely claiming `live`, reconnect schedules backoff for transient network/429/5xx while staying `reconnecting`/`catching_up`, 401/403 is `permission_required`, and only unsupported event-route/filter refusal yields `history_only`. No blanket non-permission→`history_only` mapping remains.

**No code, tests, commit or push were changed by this revision — only `docs/BUGFIX_PLAN.md`.**

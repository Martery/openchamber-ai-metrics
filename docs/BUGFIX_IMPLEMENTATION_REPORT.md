# Bug-fix implementation report — plan v2.1, review Pass 1 appended

- **Date:** 2026-11-29 (final blocker fixes) / 2026-11-28 (initial implementation)
- **Scope:** implemented `docs/BUGFIX_PLAN.md` v2.1 in the existing service/panel/store/shared code. No commit, no push, no exact performance-harness rerun, no service-semantics changes beyond the planned bug fixes.
- **Gate context:** RB-08 remains the owner-accepted `accepted-deviation` (`docs/RELEASE_DECISION.md`); this work makes no new RB-08 pass or "no-worsen" claim. RB-07 stays `pass`.

## Changes implemented

### New modules
- `src/service/decode.ts` — explicit plain-object prototype check (class instances/Date/Map/arrays rejected); `decodeSessionDetail`, `decodeSessionPage`, `decodeMessageDetail` (top-level `id` only; `info.id` is page-row-only), `decodeMessagePage` (bare/`info.id` rows, unchanged `{ data, cursor }` envelope). All failures throw `INVALID_RESPONSE` before any commit, cursor advance or completeness update.
- `src/service/source-resolution.ts` — one generation-checked `resolveSourceAndResync()` routine shared by startup, confirmed clear and reconnect. It decodes the root page, registers/rotates the source, restarts the stream on rotation, sets `sourceResolutionGeneration` only after current-generation success, completes resync and resumes frames. Permission/401/403 → `permission_required`; 404/405/501 → `history_only`; transient and malformed failures return `source_failure`; startup/clear surface source failure and never falsely claim `live`, while reconnect keeps `reconnecting`/`catching_up` and schedules backoff.
- `scripts/smoke-real-host.mjs` + `smoke:real-host` package script — opt-in, excluded from `check`/CI, fail-closed on isolation and `onReady` selection proof.

### Shared / API / store / migration
- `src/shared/cursors.ts` — `sourceGeneration` in every opaque cursor binding and in `decodeCursor` equality; pre-clear cursors cannot resume after the generation bump.
- `src/shared/contracts.ts` — `BackfillTrigger`, `BackfillRequest`, extended `JobDTO` (trigger/session counts/start/finish), nullable `SessionListItem` + `isCurrent`, `StatusDTO.currentSessionId/backfillJobs/backfillJobsOverflowCount`, `SummaryDTO.backfillJob`.
- `src/service/api.ts` — single `jobDto` mapper; POST `/backfill` validates `scope/mode/trigger` (400 `INVALID_REQUEST`), records the source-scoped current-session pointer synchronously for `panel-open`, returns 202 `{ jobId, resumed, job }`; canonical current-first session listing with synthetic placeholder and usable `limit=1` cursor; bounded active-first status projections with overflow; summary `backfillJob`; clear reruns the shared resolution routine without a completion shortcut.
- `src/service/store.ts` — extended `saveJob`, `listJobs`, `getJobsForSession`, current-host pointer helpers, error-class normalization on read, source-preserving clear.
- `src/service/migrate.ts` — schema v7 with five `jobs` columns, legacy `started_at`/`finished_at` backfills, source-aware active/lane indexes, and legacy `error_class` allowlist normalization at migration time (conditional column adds keep older-file reopens working).
- `src/service/opencode.ts` — single `normalizeErrorClass()` allowlist helper (`EMPTY_RESPONSE→INVALID_RESPONSE`, `REQUEST_FAILED→SOURCE_UNAVAILABLE`, unknown→`BACKFILL_FAILED`, `null` stays `null`).
- `src/service/schemas.ts` — archive dialect: floor `archived:boolean` and finite `time.archived`; `time.updated` is never archive/activity time.

### Backfill and live
- `src/service/backfill.ts` — shared per-`(sourceId, sessionId, scope)` lane, per-run tokens, token/cancel/generation checks after every await and before writes; supersession (`paused/SUPERSEDED_BY_FULL` with no post-invalidation commit); one-page `recent` with monotonic cap ladder and completed-recent predicate; full walk with monotonic ladder and last-valid full-cursor retention at limit-1 `CAP_EXCEEDED`; scope-aware discovery with selected-session `NOT_FOUND`, ancestor `PARENT_UNAVAILABLE`/`PARENT_CYCLE`/`DEPTH_LIMIT`, BFS descendant paging and cursor-cycle detection; per-page progress and session counts; recent-chain retention only under the completed predicate (failed/superseded reset the recent chain, rows and counters remain), full chain independent; dirty-queue-aware completion.
- `src/service/live.ts` — exact readiness expression with `sourceResolutionGeneration` and resync-only ownership; `markProcessed()` for ordinary commits; reconnect re-runs generation-checked source resolution before completing resync; SSE/decoder call sites switched; teardown-safe generation bump.

### Panel
- `src/panel/main.ts` — exactly one `panel-open` own/recent POST per genuine host-session change; none on theme/locale snapshots; latest-relevant POST job tracked by request sequence/session/scope; bounded 850 ms job polling only while queued/running, stopping on terminal state, selection change, clear, teardown and `document.hidden`, with one refresh on stop and possible resume on visibility; clear re-announces the preserved host-current session; stale POST responses ignored.
- `src/panel/history.ts` — job state/mode/scope/pages/session progress rendering, static `errorClass` label allowlist (`errorLabel`/`ERROR_LABELS`), `Unknown` for nullable session metrics/state, explicit "history still partial" for completed recent.

## Architect blocker fixes (second pass)

1. **Full supersession through API:** a `mode:'full'` request supersedes an active recent run — token invalidated, recent job persisted `paused/SUPERSEDED_BY_FULL`, recent chain reset, and a new full job queued behind the same lane. Token/cancel/generation rechecks occur after awaits and before writes/transitions; invalidated runners write nothing. API held-response test added.
2. **Recent mode:** trigger is threaded into the runner; `panel-open` uses `min(configured,50)` and manual uses configured 1–100. Automatic no-op requires the latest own/recent job `completed` with a valid one-page chain. Failed/manual/superseded recent resets only the recent chain while committed rows and counters remain.
3. **Full/cap/discovery:** a complete full chain still performs newest-tail validation; limit-1 cap failure retains the last valid cursor with its producing filters and retries that cursor without a head restart; session totals/completion are refreshed for every resolved member including newly discovered descendants; BFS discovery enforces depth 64 with `DEPTH_LIMIT`.
4. **Reconnect/SSE/clear:** 404/405/501 → `history_only`; transient network/429/5xx → reconnect backoff; source-resolution failure retries generation-checked resolution with increasing backoff until success and stays `source_failure` (sticky) until recovery; clear resets `historyOnly`, filter list and stream state.
5. **Job DTO/status:** `GET /v1/jobs/:id` uses the shared `jobDto` mapper with all fields; status performs one bounded `listJobs` query (max 10 active-first ordered jobs) and derives overflow from that same result — no duplicate query.
6. **Panel polling:** one sequenced in-flight poll with poll-generation invalidation; stops on terminal state, session/scope/host change, clear, hidden and teardown; refreshes exactly once on terminal stop and resumes on visibility; stale POST responses are checked for session/scope; `currentSession` is rendered safely with a bounded label.
7. **Smoke:** reads `summary.totalTokens.value` (not `tokenComposition`), accepts any non-null token or non-null cost measure including zero; requires structured launch evidence binding an isolated profile/service data dir and structured `onReady` selection evidence (not path-name heuristics); all failures are caught into static output. **[Superseded by the later smoke wording below — retained only as history.]**
8. **`schemas.ts`:** `NormalizedSession.activityAt` is always `null`; `time.updated` is never used for activity or archive state.

## Final blocker pass (third pass)

1. **Invalidated runners:** every job save/counter/chain/history/session/discovery write and emit now goes through token/cancel-aware guards (`saveIfLive`, `saveOwned`, `assertLive`, `valid`). Cancel/supersede owns the authoritative paused state; an invalidated runner performs no further writes. Held-response discovery/progress supersession tests added.
2. **Recent no-op/reset:** only the latest own/recent job can qualify as a completed no-op; every other new recent attempt (including automatic retry after failure) resets the recent chain while preserving committed rows and job counters.
3. **Full-cap cursor:** retained cursor's producing filters/limit are preserved across cap retries; the failed attempt is recorded separately as `capExceededAtLimit`; filters change only on a successful page.
4. **Resolution/reconnect:** explicit 404/405/501 → `history_only`; 401/403 → `permission_required`; transient 429/5xx/network → bounded resolution retries (`resolveWithBackoff`) and backoff; `streamReady` cannot bypass unresolved source identity; `source_failure` is sticky until a successful generation-checked resolution.
5. **Job SQL:** `listJobs` uses bounded SQL (`LIMIT ?`) plus a separate `COUNT(*)`; `getJobsForSession` is bounded; regression proves no more than 10 rows are loaded.
6. **Panel:** hidden-stop refreshes exactly once, visible resumes polling, `pagehide`/`beforeunload` stop polling; a host-announced own/recent job stays tracked while tree scope is displayed; empty-state refresh starts recent when no indexed metrics exist.
7. **Smoke:** reads `summary.totalTokens.value` (not `tokenComposition`), accepts any non-null token **or** cost measure including zero, validates freshness from launch/run evidence and service URL/identity binding (not an empty post-init data dir), and has an executable positive validation test with a fake isolated host.

## Final architect pass

1. **Stale-runner paths:** catch handlers and cursor/chain/history/cycle paths recheck token/cancel before permission handling, writes, cursor transitions and emits; supersession no longer deletes the chain from the stale runner's catch path. Held rejected-cap/permission and BFS cancellation/cursor-cycle supersession regressions added.
2. **Recent coalescing/latest:** a queued/running recent job is coalesced unchanged even for a manual repeat; only paused/errored resumes reset the chain; the completed no-op inspects the latest own+recent job and is invalidated by a newer full job. Newer-full and running-manual-repeat tests added.
3. **SSE/reconnect/source failure:** 404/405/501 explicitly history-only; resolution retries continue through reconnect backoff after `resolveWithBackoff` exhaustion; non-recovery capture callbacks are ignored while `source_failure` is sticky. Status, exhaustion/recovery and stickiness tests added.
4. **Panel:** only host-announced own/recent jobs survive display scope changes; manual/other-scope jobs are invalidated; each poll uses a per-request token so a stale `finally` or response cannot clear/overwrite a newer in-flight poll. Slow out-of-order and manual scope-invalidation tests added.
5. **Smoke:** reads `SummaryDTO.totalTokens.value`; the positive validation fixture uses the real SummaryDTO shape and zero-valued token/cost measures remain valid.

## Last five blockers

1. **Latest recent:** `completedRecent` queries `store.findJob(sessionId,'own','recent')` directly; a newer completed full job no longer defeats the no-op; an active full job is still handled earlier by coalescing. The superseding owner deletes the recent chain synchronously while stale catch/cursor paths do not. Updated `backfill-rules.test.ts` and `stale-runner.test.ts` expectations, including an owner-deletion marker to detect stale writes.
2. **BFS:** `assertLive()` runs immediately after the awaited parentID page before children/cursor/history writes; the stale-write regression spies on `commitDiscoveryMembership` to detect an attempted post-cancellation write.
3. **SSE:** 404/405/501 (initial and after the 400 fallback) set `historyOnly=true`, `streamReady=false`, emit `history_only` and return. Real SSE status tests added for each status and for fallback→404.
4. **Reconnect/source failure:** `resolutionPending` drives a recurring backoff timer; scheduled ticks use a single generation-checked attempt so every reconnect/clear backoff tick retries even after `resolveWithBackoff` exhaustion. While pending/sticky-failure, `catching_up`/`live` capture callbacks are ignored; only resolution progress and authoritative permission/history-only states apply. A real service integration test observes sticky `source_failure` followed by recovery.
5. **Regressions:** real SSE-route, post-exhaustion reconnect, and detectable BFS stale-write tests added alongside the updated expectations.

## Final three blockers

1. **Recent reset selection:** `start()` uses `store.findJob(sessionId,'own','recent')` directly instead of the bounded `getJobsForSession` list; a regression with 12 newer completed full jobs proves an older paused recent job is still found and its chain reset.
2. **Scheduled resolution retries:** `resolutionOrigin` preserves the originating startup/clear/reconnect failure mode; scheduled retries apply the outcome with that origin, so startup/clear retries stay `source_failure` (only explicit `resolving_source` progress) until a successful generation-checked resolution. The real service reconnect test now rejects any intervening `catching_up`/`reconnecting`/`live` before recovery.
3. **BFS cursor-cycle:** the regression spies on `setSessionHistoryState` and asserts zero attempted history writes after cancellation, rather than relying on pre-existing partial state.

## Last three blockers

1. **Recent reset selection:** the regression now uses a **failed** recent job with `errorClass`, twelve newer completed full jobs and no active job; `start()` uses direct `findJob('own','recent')`, creates a new recent job and deletes the stale chain.
2. **Resolution origin immutability:** a `stickyFailure` flag plus an origin captured once per scheduled retry prevents a concurrent reconnect from replacing a pending startup/clear origin; `setCaptureState` does not clear sticky `source_failure` on retry progress. Added an overlapping startup/clear-plus-reconnect service regression that forces SSE reconnects, asserts `source_failure` stays sticky until recovery, and rejects downgrade states.
3. **BFS cycle path:** the first child page returns immediately, the second cyclic page is held, cancellation occurs between them, and the `setSessionHistoryState` spy records zero writes after the post-await cursor-cycle guard.

## Tests

New: `test/unit/decode.test.ts`, `test/unit/readiness.test.ts`, `test/unit/backfill-rules.test.ts`, `test/unit/schemas-dialect.test.ts`, `test/unit/job-projection.test.ts`, `test/unit/smoke-validation.test.ts`, `test/integration/current-chat.test.ts`, `test/integration/runner-lane.test.ts`, `test/integration/depth-limit.test.ts`, `test/panel/job-state.test.ts`.

Updated existing suites without dropping source-isolation, no-mutation, privacy, pagination or route-read assertions: `test/unit/cursors.test.ts`, `test/unit/api-pages.test.ts`, `test/unit/stage5-dto.test.ts`, `test/unit/review-pass2.test.ts`, `test/panel/ux.test.ts`, `test/panel/stage5-ux.test.ts`, `test/integration/review-pass3.test.ts`, `test/integration/review-pass4-6.test.ts` (readiness truth table at lines 147-182, schema v7, cap-chain preservation), plus typed `SummaryDTO.backfillJob: null` fixtures and exact `JobDTO` POST mocks. Discovery tests that exercise a tree pass `scope:'tree'`.

## Commands and results

| Command | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npm test` | PASS — **56 files / 317 tests** in the final `npm run check` (earlier 51-file/316-test counts in this report are intermediate and superseded) |
| `npm run check` | PASS — typecheck, tests, build, manifest, install smoke, artifact verification |
| `npm run test:perf` | PASS — **3 files / 12 tests** (hermetic sampler/budget tests only) |
| `npm run smoke:real-host` | **BLOCKED** — fails closed with `SMOKE BLOCKED — missing …` (see below) |
| `node spike/perf-harness.mjs` | **NOT RUN** — owner decision forbids further exact reruns; RB-08 stays `accepted-deviation` |

## Real-host smoke status

`scripts/smoke-real-host.mjs` was invoked and failed closed immediately with `SMOKE BLOCKED — missing OPENCHAMBER_REAL_SERVICE_URL`. No user profile, installed extension or user metric data was touched.

## Focused review Pass 1 (HG-1, MIG-1)

- **HG-1:** `src/service/api.ts` no longer maps the already-normalized `Backfill.findJobForSession()` result through the raw-row `jobDto()` helper. `SummaryDTO.backfillJob` now returns the camelCase JobDTO directly; `jobDto()` remains the single mapper for raw store rows (`GET /v1/jobs/:id`, status). `test/unit/summary-job.test.ts` uses a real `Store` + `SourceState` + `Backfill`, saves a job with every field populated and asserts `summary.backfillJob` equals the exact expected JobDTO (all 14 fields, key set included).
- **MIG-1:** `src/service/migrate.ts` v7 migration is now one atomic transaction: conditional column adds, legacy `started_at`/`finished_at` backfills, both source-aware indexes, `error_class` allowlist normalization, and `PRAGMA user_version = 7` all commit together or roll back together. Conditional column checks are retained for partially upgraded files. `test/integration/migrate-v7.test.ts` builds v6 fixtures with completed/failed/paused/queued jobs and raw error classes, verifies schema/backfill/index/normalization/version, checks reopen idempotence, and forces a normalization failure with a trigger to prove full rollback with `user_version` still 6 and no v7 columns/indexes.
- **Commands:** `npm run typecheck` PASS; targeted `vitest run` of `api.test.ts`, `api-pages.test.ts`, `api-route-branch.test.ts`, `summary-job.test.ts`, `migrate-v7.test.ts`, `review-pass4-6.test.ts`, `canaries.test.ts` — **7 files / 48 tests PASS**. No full `check`, no exact perf harness, no commit or push in Pass 1.

## Focused review Pass 2 (HG-2, HG-3, HG-4, HG-6 + hardening)

- **HG-2:** `src/service/backfill.ts` reconstructs `sessionsCompleted` from mode-specific chains (`modeChainComplete`: full needs a complete chain plus `historyState==='complete'`; recent needs a generation-matched one-page chain) and recounts after every member and after descendant changes. A persisted count is never replayed onto a resumed run, and every member is still walked so a complete full chain is re-tail-validated. Tree member resolution falls back to the selected session when the resolved root is unreachable, retaining rows on ancestor failures. `test/integration/review-pass2.test.ts` covers own/tree pause-resume with a new descendant and asserts final `sessionsCompleted===sessionsTotal` (1 and 5).
- **HG-3:** `start()` now queues only new jobs, explicit paused resumes and startup resumes; queued/running duplicates coalesce without queueing another runner. An explicit paused resume queues behind a draining stale lane and invalidates it with a fresh token. The regression holds an active job, issues duplicate starts (one job row, one read), forces pause, and asserts no automatic retry or extra reads before an explicit resume completes.
- **HG-4:** ancestor `PARENT_UNAVAILABLE`/`PARENT_CYCLE` and ancestor/BFS `DEPTH_LIMIT` no longer throw terminal failures: they set a per-job error class, keep rows, force the selected session's history partial, and finish `paused` with `finishedAt:null`. Selected-session `NOT_FOUND` remains terminal with no row. Own and tree regressions cover 404/cycle/depth; `test/integration/depth-limit.test.ts` expectation changed from `failed` to `paused`.
- **HG-6:** BFS starts at the highest reachable root (tracked through the ancestor walk) with true root-relative depths instead of queuing every ancestor at depth 0. The deep-ancestor-plus-descendants >64 test asserts three detail reads, exactly two list reads per node (initial + descendant re-check), and that `d62` (root depth 64) is the guard boundary while `d63` is never discovered.
- **Hardening:** private `discover()` calls in `test/unit/cursor-invalidation.test.ts` and `test/integration/review-pass3.test.ts` now pass a real token/job id and `scope:'tree'`.
- **Commands:** `npm run typecheck` PASS; targeted `vitest run` of `review-pass2.test.ts`, `backfill.test.ts`, `backfill-500.test.ts`, `depth-limit.test.ts`, `runner-lane.test.ts`, `stale-runner.test.ts`, `backfill-rules.test.ts`, `cursor-invalidation.test.ts`, `review-pass3.test.ts`, `review-pass4-6.test.ts`, `review-gaps.test.ts`, `state-transitions.test.ts`, `canaries.test.ts` — **13 files / 100 tests PASS** (95 before the three blocker fixes). No full `check`, no exact perf harness, no commit or push in Pass 2.

### Pass 2 blocker fixes

1. **Ancestor error classification:** `discover()` maps only an ancestor `NOT_FOUND` to `PARENT_UNAVAILABLE`; `PERMISSION_REQUIRED`, network, inactivity, malformed-response and every other code are rethrown to the `run()` catch as terminal failures. Regressions cover all four non-404 classes for own and tree scopes (no member rows committed).
2. **Structural pausing is tree-only:** `ancestorErrors` and the forced partial history are set only for `scope==='tree'`. Own-scope ancestor `PARENT_UNAVAILABLE`/`PARENT_CYCLE`/`DEPTH_LIMIT` now finish `completed` with `errorClass:null`, `finishedAt` set and complete history while retaining rows. `review-pass2.test.ts` own-vs-tree tests assert both outcomes; selected-session `NOT_FOUND` remains terminal for both scopes.
3. **Recent chain preservation:** paused resumes never delete a valid current-generation one-page recent chain; only failed, superseded and new terminal attempts reset it. Recent members whose one-page chain is complete are skipped (page counts unchanged), while full mode still re-walks and tail-validates. Own/tree pause-resume regressions assert preserved chains, unchanged `pagesCommitted` and `sessionsCompleted===sessionsTotal`.

## Focused review Pass 3 (HG-5, HG-7, HG-8)

- **HG-5:** token/cancel/generation, the dirty queue, descendant changes, ancestor errors and per-member completeness are now re-evaluated **after** the final yield; the tautological `complete && !descendantsChanged` assignment was removed. Any pause (dirty queue, unstable tree/tail, changed descendants, ancestor error) writes one checkpoint across all members: every full chain is reopened (`complete:0`, last cursor retained) and every member's history is set partial. `test/integration/review-pass3-final-yield.test.ts` introduces dirtiness during the widened final-yield window and asserts a paused job with `finishedAt:null`, `complete:0` and partial history for every member. The prior descendant-change expectation in `test/integration/backfill.test.ts` was updated to the new all-member reopen rule.
- **HG-7:** after active coalescing and the direct-`findJob` completed automatic no-op, every new recent attempt (manual or automatic retry) unconditionally deletes `messages:recent`; rows and job counters survive. `test/unit/backfill-rules.test.ts` adds a completed-recent → new-failed-attempt regression proving the chain is absent while the completed job's `pagesCommitted` is unchanged.
- **HG-8:** newest-tail validation uses the same monotonic ladder (`50 -> 10 -> 1`) as the walk, never calls `recordPage`, and at limit 1 keeps an explicit `walkExhausted` tail-only checkpoint with the last valid cursor, `complete:0` and partial history, then fails with the originating cap class (`CAP_EXCEEDED` / `TRANSFER_CAP_EXCEEDED`). A resumed tail-only run skips the walk: one tail read, no page replay and no duplicate step commit. Tests cover the 413 and transfer-cap ladders, limit-1 retention and the retry/no-duplicate-commit path.
- **Commands:** `npm run typecheck` PASS; targeted `vitest run` of `review-pass2.test.ts`, `review-pass3.test.ts` (original, with Pass 2 hardening restored), `review-pass3-final-yield.test.ts`, `backfill.test.ts`, `backfill-500.test.ts`, `depth-limit.test.ts`, `runner-lane.test.ts`, `stale-runner.test.ts`, `backfill-rules.test.ts`, `cursor-invalidation.test.ts`, `review-pass4-6.test.ts`, `review-gaps.test.ts`, `state-transitions.test.ts`, `canaries.test.ts` — **14 files / 104 tests PASS**. No full `check`, no exact perf harness, no commit or push in Pass 3.

### Pass 3 blocker fixes

1. **Tree-recent member resets:** a fresh recent attempt is recorded when `start()` creates the job; `run()` deletes `messages:recent` for every resolved member before the first pass and again for descendants found in the later discovery pass, so each member refetches exactly one newest page. Ordinary paused resumes keep the fresh flag absent and continue to preserve/skip complete one-page chains. `test/integration/review-pass3-tree-recent.test.ts` covers completed→manual and failed→automatic new tree-recent attempts (one read per member, `sessionsCompleted===sessionsTotal`) plus a paused resume that skips all complete chains.
2. **walkExhausted scope:** the tail-success checkpoint now sets `walkExhausted` only when the newest head is stable; an unstable tail deletes the flag, so a retry resumes from the head instead of tail-only. `test/unit/backfill-rules.test.ts` adds an unstable-tail → changed-head → successful-rewalk regression asserting the headless route was re-read, four steps indexed and a complete chain.
3. **Commands (final):** `npm run typecheck` PASS; targeted `vitest run` of the 15 files above (`review-pass2`, `review-pass3`, `review-pass3-final-yield`, `review-pass3-tree-recent`, `backfill`, `backfill-500`, `depth-limit`, `runner-lane`, `stale-runner`, `backfill-rules`, `cursor-invalidation`, `review-pass4-6`, `review-gaps`, `state-transitions`, `canaries`) — **15 files / 108 tests PASS** (104 before these two blockers). No full `check`, no exact perf harness, no commit or push.

### Pass 3 recent-chain ownership blocker

- **Persistent ownership:** each one-page recent chain now records `filtersJson.recentOwner` as `${jobId}:${startedAt}`. `modeChainComplete`/`completedMembers` accept an owner and only skip a complete, current-generation chain written by that same attempt; the completed automatic no-op (still direct `findJob`) requires a matching owner too. `run()` resets and refetches every unowned member, including descendants found in the second discovery pass. `freshRecentJobs` is removed. A superseded paused job gets a rotated `startedAt` on resume so pre-supersession chains can never be reused; new jobs, queued cancels and restarts follow the same durable rule (new job id / unset start / preserved start).
- **Regressions:** `test/integration/review-pass3-tree-recent.test.ts` now covers a completed/failed prior attempt followed by a new attempt, an ordinary paused resume (skips owned chains), tree supersession → recent resume (all members refetched once), queued cancel → resume (foreign-owned chains reset, all refetched once), and a restart with a fresh `Backfill` over the same store (only owned completed chains preserved, the rest refetched once).
- **Commands (final):** `npm run typecheck` PASS; targeted `vitest run` of the 15 files listed above — **15 files / 111 tests PASS** (108 before this blocker). No full `check`, no exact perf harness, no commit or push.

### Pass 3 startedAt / attempt-nonce blocker

- **Durable nonce:** recent-chain ownership is now `${jobId}:${nonce}` where the nonce is a persisted `recent-attempt:<jobId>` entry in `sync_state` (an equivalent durable field, so no schema bump; a fallback derives the nonce from an existing chain owner for legacy rows). `JobDTO.startedAt` is never modified by any resume, including `SUPERSEDED_BY_FULL`; only the nonce rotates when a new attempt must invalidate old chains (superseded resume). Ordinary paused resumes and service restarts preserve the nonce.
- **Regressions:** the supersession test now asserts the nonce changed while `started_at` stayed identical and every member's chain carries the rotated owner. A new direct regression seeds a late-discovered descendant with `recentOwner:'foreign:1'`, verifies exactly one refetch and that its chain is rewritten to the current attempt owner (the job pauses for the changed descendant set, as expected).
- **Commands (final):** `npm run typecheck` PASS; targeted `vitest run` of 17 files (the 15 previous plus `migrate-v7.test.ts` and `summary-job.test.ts`) — **17 files / 116 tests PASS** (111 before this blocker). No full `check`, no exact perf harness, no commit or push.

## Focused review Pass 4 and final verification

- **HG-9:** `src/panel/main.ts` resolves the visible job with explicit precedence: a job returned by a relevant POST, then `summary.backfillJob` for the selected session/scope, then a status job matching the selected session and scope (preferring a non-terminal match). A regression puts an unrelated status job first and asserts the matching status job is selected without starting a poll.
- **HG-10:** `scripts/smoke-real-host.mjs` parses the service URL, rejects URL credentials and non-loopback hostnames before any request, uses `redirect:'error'` on every request, and rejects a future `startedAt` in launch evidence. Regressions cover a non-loopback URL, credential-bearing URL, future `startedAt`, and a local 302 target that records zero requests and never receives the token; all outputs remain static.
- **Hardening:** POST-returned terminal jobs are tracked without polling and refreshed once; a genuinely deferred earlier POST response can no longer replace a newer POST job. Report wording was corrected to `summary.totalTokens.value` with non-null token **or** non-null cost (zero valid), and intermediate statements are marked superseded.
- **Final commands:** `npm run check` PASS — typecheck + **56 files / 316 tests** + build (`panel/main.js`, `panel/main.css`, `service/main.js`, `dist/extension`) + manifest (floor SDK 2.7.3) + install smoke + artifacts (`5 files`, byte-for-byte mirrored, no TS sources). `npm run test:perf` PASS — 3 files / 12 tests. No `spike/perf-harness.mjs`, no real-host smoke against user data, no commit, no push.
- RB-07 remains `pass`; RB-08 remains `accepted-deviation` — no new exact perf claim is made.

### Final HG-9 blocker

- `src/panel/history.ts` no longer falls back to `statusDTO.backfillJobs[0]` or `summary.backfillJob`; the status line renders only the resolved relevant job passed by `src/panel/main.ts`. A regression with only an unrelated status job asserts that no unrelated job text appears and that no polling starts. `panel/main.js` and `dist/extension` were rebuilt and byte-verified.
- **Final commands:** `npm run build` PASS; `npm run check` PASS — typecheck + **56 files / 317 tests** + build + manifest + install smoke + artifacts; `npm run test:perf` PASS — 3 files / 12 tests. No commit, push, exact perf harness, or real-host smoke against user data.

### Exact remaining smoke evidence

No real-host smoke evidence has been supplied; `smoke:real-host` was **not** run against user data, and the executable validation is hermetic only (a fake isolated service in `smoke-validation.test.ts`). All inputs below must be supplied by the operator (no paths are guessed):
- `OPENCHAMBER_REAL_SERVICE_URL` — must be an absolute **HTTP loopback** URL (`127.0.0.1`, `localhost`, `::1`) with **no URL credentials**; `OPENCHAMBER_REAL_SERVICE_TOKEN`, `OPENCHAMBER_REAL_SESSION_ID`, `OPENCHAMBER_REAL_HOST_VERSION`.
- `OPENCHAMBER_REAL_LAUNCH_EVIDENCE` — JSON asserting `isolated:true`, `profileDir`/`serviceDataDir` matching the supplied dirs, `serviceUrl` matching the actual service URL, `hostVersion` matching the reported version, `fresh:true`, and a `startedAt` that is **not in the future** and within 30 minutes. Freshness comes from this launch/run evidence and live service status, **not** from an empty post-init data directory.
- `OPENCHAMBER_REAL_ONREADY_EVIDENCE` — JSON with `onReady:true` and `sessionId` equal to the requested session, proving structured `onReady` selection rather than `/api/session/active` inference or a path-name heuristic.
- A positive executable validation against a fake isolated service is already green in `test/unit/smoke-validation.test.ts`; the real-host evidence above is still required for a real PASS.
- The smoke then requires one own/recent `panel-open` job with `pagesCommitted===1`, current-first listing, `indexedSteps>0`, a **non-null** `summary.totalTokens.value` **or** non-null `sessionRecordedCost.value` (zero is valid), one assistant step row, and a repeat POST no-op. It never calls `/v1/data/clear` and prints only static labels. `test/unit/smoke-validation.test.ts` covers fail-closed behavior for missing inputs, non-isolated launch evidence, non-loopback/credential-bearing URLs, local redirects (no-follow, no token leaked), and future `startedAt`. **This replaces the earlier `tokenComposition.totalTokens.value>0` statement, which is superseded.**

With those inputs the script verifies status → one own/recent `panel-open` → current-first listing → bounded job poll (recent/own, `pagesCommitted===1`) → summary with indexed steps and a token/cost measure → exactly one `steps?scope=own&limit=20` read → repeat POST as a no-op. It never calls `/v1/data/clear` and prints only static labels and HTTP/job status.

## Known limitations

- No real 2.8 or 2.7.3 host smoke evidence is claimed; the smoke is blocked on operator-provisioned isolation/selection inputs.
- No new exact performance evidence: RB-08/AC-10 retain the prior accepted-deviation record; no new RB-08 pass or no-worsen claim is made.
- ETW/WPR native attribution from `docs/PERF_PROFILE.md` remains unavailable in this non-admin environment; no native attribution was added.
- The panel runs in a local polling loop bounded to one visible job; no idle polling or upstream reads are triggered by polling alone.
- Artifacts were rebuilt (`panel/main.js`, `panel/main.css`, `service/main.js`, `dist/extension`) and byte-verified; no commit or push.

## Acceptance mapping (SPEC §10 / plan v2.1)

| Acceptance | Evidence |
|---|---|
| 1 fail-closed decoding | `decode.test.ts` (wrapped/bare, no fallback, prototype/class rejection, page/item validation) |
| 2 canonical current-first list | `current-chat.test.ts` (synthetic current, `limit=1` continuation, nullable fields) |
| 3 discovery/ancestor/BFS | `backfill-rules.test.ts`, `backfill.test.ts`, `backfill-500.test.ts`, `review-pass3.test.ts` |
| 4 one resolution routine / readiness / SSE | `readiness.test.ts`, `review-pass4-6.test.ts:147-182`, `live-lifecycle.test.ts`, `review-pass4-6.test.ts` |
| 5 recent one-page / cap ladder / full limit-1 | `backfill-rules.test.ts` |
| 6 runner lane / supersession / chain retention | `runner-lane.test.ts`, `backfill-rules.test.ts` |
| 7 jobs/status/panel/visibility | `api.test.ts`, `api-pages.test.ts`, `job-state.test.ts`, `ux.test.ts`, `stage5-ux.test.ts` |
| 8 real-host smoke | blocked — exact structured evidence listed above; validation covered by `smoke-validation.test.ts` |
| Blocker regressions | API/discovery supersession (`runner-lane.test.ts`), stale held rejection/BFS detected writes (`stale-runner.test.ts`), recent coalescing/latest + cap filters (`backfill-rules.test.ts`), depth (`depth-limit.test.ts`), resolution statuses/exhaustion/recovery/sticky failure (`readiness.test.ts`), real SSE statuses (`sse-status.test.ts`), real post-exhaustion reconnect (`reconnect-resolution.test.ts`), bounded job SQL (`job-projection.test.ts`), panel lifecycle (`job-state.test.ts`), smoke validation (`smoke-validation.test.ts`), activity dialect (`schemas-dialect.test.ts`) |
| 9 regression/privacy/perf accounting | full `npm run check` + `npm run test:perf`; privacy canaries green; RB-08 deviation unchanged |

**Status:** implementation and hermetic verification complete. Stopping here — no commit, no push, no exact perf rerun, no further code change.

# Consolidated Review Fix — Passes 1–3

- **Date:** 2026-11-28
- **Scope:** Passes 1, 2 and 3 of the consolidated review only. **Passes 4–10 are not implemented** and must not be claimed. No commit, no push.
- **Discipline:** local tests and source changes only; no OpenCode session, prompt, tool, config or workspace mutation.

## Pass 1 — Session merge / activity (`src/service/store.ts`, `src/service/schemas.ts`, `src/service/live.ts`, `src/service/backfill.ts`)

- **Null-aware activity:** `null/null → null`, one null takes the known value (including explicit `0`), both take `Math.max`; timestamps are never downgraded. Added `Store.touchActivity()` for generation-checked lifecycle updates.
- **Cumulative group:** cost, tokens, `cost_source`, `cost_kind` and `cum_observed_at` are replaced only when the incoming observation is non-null and there is no stored observation or the incoming timestamp is `>=` the stored one. An initial insert with nulls is still allowed.
- **Metadata group:** `parent_id`, `project_id`, `archived` and `metadata_observed_at` are replaced only when the incoming timestamp is non-null and newer; equal timestamps are first-wins; null incoming never erases stored values. When an existing row loses the metadata comparison, the stored `parent_id`/`project_id` are bound verbatim, including stored `NULL`; only an initial insert or a winning incoming timestamp supplies the incoming values.
- **No fabricated timestamps:** `normalizeSession()` returns `null` for both `observedAt` and `metadataObservedAt` when `time.updated` is missing; `normalizeEvent()` keeps `at: null` when the event has no timestamp (dedupe uses key fields, not the clock); `sessionSnapshot()` keeps `activityAt: null`.
- **Activity sources:** only user/assistant messages (backfill and tail resync) and execution lifecycle events advance activity. Compaction, system and synthetic roles are excluded. `test/integration/recovery.test.ts` was updated accordingly (its compaction-only fixture now expects activity `900` from the user message instead of `1100` from compaction).
- **Retention:** null activity rows are never aged out; `applyRetention()` still deletes only sessions with known old activity.

**Tests:** `test/unit/review-pass1.test.ts` (5 tests) — null/zero/stale/equal/newer, parent/project/archive guards, timestamp monotonicity, retention null safety, touch generation guard, no fabricated timestamps.

## Pass 2 — Source namespace rotation (`src/service/source.ts`, `src/service/store.ts`, `src/service/live.ts`, `src/service/main.ts`)

- `SourceState` now owns a mutable namespace. `registerStable()` returns `true` on a project mismatch, no surviving anchor, or ambiguous anchor overlap, and rotates via `SourceState.rotate()`.
- `Store.rotateSource()` atomically inserts a **new** source row, moves the `source_id`/anchors/projects/generation meta pointers and bumps the global revision. Old namespace rows, jobs and chains are retained but are no longer reachable through current-source lookups.
- `Store.getJob()`, `findJob()`, `findActiveJob()` and `activeJobs()` are scoped to the current source; cursors bind `sourceId`, so old cursors fail validation after rotation.
- Initial resolution in `src/service/main.ts` is generation-checked. On rotation it retires backfill jobs/reconciliation, restarts the SSE stream (`LiveCapture.restartForSourceRotation()` aborts old readers/timers, clears history-only and re-subscribes) and re-marks initial resync completion.
- `LiveCapture.handleFrame()` rejects frames whose captured generation or source ID no longer matches, before dirty marking, persistence or hints.

**Tests:** `test/unit/review-pass2.test.ts` (4 tests) — mismatch rotation with old rows preserved and cursor invalidation, restart reusing the rotated namespace, old jobs/chains/reads unable to commit, stale frames causing zero hints/persistence.

## Pass 3 — Cursor / traversal (`src/service/backfill.ts`, `src/service/live.ts`, `src/service/store.ts`)

- A CAP/413 during backfill first validates both the request generation and the job generation; a stale response raises `STALE_BATCH` **before** any chain deletion.
- Cap invalidation uses `Store.deleteChain(sessionId, chainId)` — only the current directional chain, never all chains.
- The 100-page descendant cap, the 200-page resync cap and the 200-page final-message fallback cap are removed. Repeated cursors are detected at each level:
  - backfill message chain → structured `CURSOR_CYCLE`, job `failed`, committed rows preserved, history partial;
  - descendant discovery → `CURSOR_CYCLE` with history set partial;
  - tail resync → leaves `resyncRequired` set and returns incomplete (no false completion);
  - fallback list read → retries at the next page size.
- `parentID`, `limit` and cursor-only continuation rules are preserved (no `order` on continuations).

**Tests:** `test/integration/review-pass3.test.ts` (5 tests) — stale generation during 413 with no chain deletion, other directional chain survives, >100 descendant pages, >200 resync pages, and cycles at descendant/resync levels without false completion.

## Remaining Pass 1–3 gaps (fixed)

1. **Stored-null metadata:** the merge now binds `prior.parent_id` / `prior.project_id` directly (including `NULL`) when the incoming metadata loses; incoming values are used only on initial insert or a winning timestamp. Regression tests cover stale and equal incoming values against a stored null.
2. **Missing event time:** `normalizeEvent()` no longer fabricates `Date.now()`; `at` stays `null`. An execution event without a timestamp leaves session activity `null` and carries no event time.
3. **Startup SSE:** `LiveCapture.pauseFrames()` is called before the initial stream starts; frames are buffered by `enqueueFrame()` and applied by `resumeFrames()` only after source resolution. Rotation discards buffered old-source frames before they can write. A delayed initial session response with an SSE event before resolution produces no old-source write.
4. **Rotation cleanup:** `clearRotationState()` clears dirty, `resyncRequired`, watched leases, last-safety timestamps, retry counts, in-flight entries and event-gap markers; `Store.rotateSource()` retires old-source jobs (`paused`, `SOURCE_ROTATED`) using the old source ID. Tests prove no transient state survives and old jobs never resume under the new source.
5. **Stale final fallback:** `readFinalMessage()` takes the captured generation and source ID, rechecks both after every await, and writes history state only with the captured source ID when still current. Rotation during the fallback with a reused session ID leaves the new-source history untouched.
6. **Fallback warnings:** a 250-page fallback locates its target with no page cap, and a self-loop cursor advances through 50→10→1 without falsely completing; both are covered by tests.

7. **Null-time/null-ID events:** dedupe/record identity now uses a separate local observation sequence when a frame has neither a host event ID nor a timestamp. `event.at` stays `null` and is never used for activity or DTO time; three such events remain three distinct stored retries with `scheduledAt: null`.
8. **Rotation reset:** `clearRotationState()` also resets source-scoped `firstCommitSeen` and reconnect `retries` alongside dirty/resync/watch/safety/retry/in-flight state.
9. **Local identity across restarts:** the local record identity now includes a persisted per-instance nonce (`Store.allocateLocalNonce()`), the captured source generation and the observation sequence. A `LiveCapture` restart under the same `source_id` can no longer reuse IDs, so ID-less/time-less events are not swallowed by `INSERT OR IGNORE`.

**Tests:** `test/integration/review-gaps.test.ts` (10 tests) covering all six gaps plus the three additional blockers, including the 250-page and self-loop warning cases and the LiveCapture restart regression.

## Verification

| Command | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npm test` | PASS — **29 files / 162 tests** (24 new tests: 14 for Passes 1–3 and 10 for the remaining gaps/blockers) |
| `npm run build` | PASS |
| `npm run verify:manifest` | PASS — floor SDK 2.7.3 |
| `npm run smoke:install` | PASS — folder-installable layout |
| `npm run check` | PASS — full sequence |

## Remaining work (not implemented)

**Passes 4–10 of the consolidated review are out of scope here and were not started.** No evidence is claimed for them. Stage 6 release limitations from `docs/STAGE_6_REPORT.md` also remain unchanged: RB-03 cross-platform, real 2.8 `ctx.session.tokens`, RB-05/RB-06 promotion, committed artifacts and non-gating RB-09.

**Stop after Pass 3.**

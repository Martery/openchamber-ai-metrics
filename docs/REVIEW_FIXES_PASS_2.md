# Consolidated Review Fix — Passes 4–6

- **Date:** 2026-11-28
- **Scope:** Passes 4, 5 and 6 of the consolidated review only. **Passes 7–10 are not implemented** and must not be claimed. No commit, no push.
- **Discipline:** local source/test changes only; no OpenCode session, prompt, tool, config or workspace mutation.

## Pass 4 — Transport classes and permissions

- `src/service/opencode.ts` now emits distinct extension-owned codes: `CAP_EXCEEDED` (HTTP 413), `TRANSFER_CAP_EXCEEDED` (8 MB cumulative byte cap), `JSON_INACTIVITY` (JSON body/header stall), `PERMISSION_REQUIRED`, `ABORTED`, `REDIRECT_REFUSED` and `INVALID_RESPONSE`. Upstream bodies are never surfaced.
- The SSE subscriber (`src/service/live.ts`) has a **header/connect inactivity timer** (`SSE_HEADER_INACTIVITY`) separate from the resettable body inactivity timer (`SSE_INACTIVITY`). Only a **400** filter rejection negotiates the fallback subset and then history-only; a 401/403 sets `SourceState.blockReads()`, reports `permission_required`, and stops reconnects. No unfiltered stream is ever requested.
- Permission failures are surfaced by backfill/discovery (`errorClass=PERMISSION_REQUIRED`), reconciliation (no read, cache retained) and the final-step path (no read). `/v1/status` exposes `permissionRequired`; `captureMode` reports `permission_required`.
- Backfill and final-message fallback accept the new transfer-cap code as a page-size restart class.

**Tests:** `test/integration/review-pass4-6.test.ts` — distinct code matrix; 400 negotiation vs 403 single-attempt block; permission propagation to backfill/reconcile/final step. Existing transport expectations were updated for the two newly distinct codes. Blocker fixes keep non-redirect `TypeError`s as `NETWORK_ERROR`, map HTTP 413 to `CAP_EXCEEDED`, and call `SourceState.blockReads()` for JSON 401/403 from backfill (including descendant discovery and every page), reconcile, lifecycle reads, resync reads and retries, final-step reads and retries, and startup source resolution. Backfill/reconcile permission failures notify main to set `permission_required` and close the existing SSE; no further reads or retries occur. A startup 401 yields `permission_required` (never `history_only`). Redirect classification uses cause/type including Undici `UND_ERR_REDIRECT` and real fetch causes, body-read network errors pass through `classifyTransportError`, and `AbortError` maps to `ABORTED`.

## Pass 5 — First-commit live gating

- `LiveCapture.readyForLive` now requires `running && streamReady && resyncComplete && firstCommitSeen`, and `emitState()` stays `catching_up` until that first commit.
- `firstCommitSeen` is set **only** after a committed final-step path (authoritative or explicitly partial). Backfill/discovery/reconcile `onChanged` calls in `src/service/main.ts` no longer set the local first-commit flag.
- `completeInitialResync()` alone leaves the service in `catching_up`. `stop()` and `resetAfterClear()` reset `firstCommitSeen`; clear emits `catching_up` until a new live commit arrives.

**Tests:** `test/integration/review-pass4-6.test.ts` — resync-only and non-live commits stay `catching_up`; a committed live final step yields `onFirstCommit` and `live`; clear returns to `catching_up`.

## Pass 6 — Unreadable / interrupted steps

- `normalizeEvent()` now carries allowlisted numeric/identifier event fields (`tokens`, `cost`, `status`) alongside the existing type/error fields; no raw event content is retained.
- Schema migrated to **v6** (`src/service/migrate.ts`): v4 added `event_type`, five `event_*_tokens`, `event_cost_usd`, `event_status` and `outcome`; v5 adds an explicit `persistence` flag (`partial` vs `authoritative`) and backfills legacy partial rows to `persistence='partial'`. v6 adds an allowlisted `event_at` column so timestamp-less partial rows still have a deterministic tree-state timestamp; no activity time is fabricated from the clock. Reopening an older database upgrades in place; no data is reset.
- When the final message is unreadable, the committed step keeps those allowlisted event measurements, sets **all timing fields to null**, marks history partial and assigns an explicit `outcome` (`completed|failed|interrupted|timing_unavailable`). A later authoritative message upgrades the row because its `field_hash` differs.
- Explicit outcomes are exposed in `StepRowDTO` and `LatestStepDTO` (`outcome`, `eventStatus`, `partial`), in `TreeRowDTO` (`interruptedSteps`) and in `FailureSummary` (`failureRateDenominator = completed + failed`, excluding interruptions from the denominator).

**Tests:** `test/integration/review-pass4-6.test.ts` — unreadable-ended partial step and later authoritative upgrade; interrupted/failed outcomes and denominator; 404/JSON-inactivity fallback returns null rather than false completion; schema migration/reopen. Final API blockers: `outcome==='interrupted'` is filtered before errorType-based `step_failed`, `failedSteps` and `failureRateDenominator` logic, verified at the API level with an interrupted row carrying `errorType`; timestamp-less partial interrupted rows update tree state via the allowlisted `event_at` without fabricating activity time. A combined regression persists that row, closes and reopens the Store, and asserts `eventAt`/`persistence`/`outcome` survive with tree state and status still `interrupted`. Blocker fixes: partial rows are no longer added to `completedReads` and stay re-readable via the persisted `persistence='partial'` flag (`Store.isPartialStep`); only true partial rows are retried/upgraded while authoritative rows dedupe permanently. Authoritative `outcome` is derived from message `finish`/`errorType` plus final-event status, with explicit interruption taking precedence over an error type, so an authoritative interrupted message is `interrupted` and not retried; tree state and `status` reflect it. `FailureSummary.interruptedSteps` counts step interruptions and `failureRateDenominator` excludes them; interrupted partial rows remain `partial`.

## Verification

| Command | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npm test` | PASS — **30 files / 184 tests** (22 Pass 4–6 tests, including the combined reopen/partial-interrupted regression) |
| `npm run build` | PASS |
| `npm run verify:manifest` | PASS — floor SDK 2.7.3 |
| `npm run smoke:install` | PASS — folder-installable layout |
| `npm run check` | PASS — full sequence |

## Limitations / remaining work

- **Passes 7–10 of the consolidated review are out of scope here and were not started.** No evidence is claimed for them.
- Transport tests use fake servers/timers; real 8 MB and 20-second wall-clock host transfers were not re-run in this pass. The Stage 6 floor smoke and §9.2 protocol evidence remain unchanged.
- Stage 6 release limitations remain: RB-03 cross-platform, real 2.8 `ctx.session.tokens`, RB-05/RB-06 promotion, committed artifacts and non-gating RB-09.

**Stop after Pass 6.**

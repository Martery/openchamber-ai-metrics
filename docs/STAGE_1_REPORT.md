# Stage 1 Report — Minimal Vertical Slice (architect-corrected)

- **Date:** 2026-11-27/28
- **Scope:** Stage 1 only (PLAN.md items 10–17). No Stage 2+ work, no commits, no pushes.
- **Prerequisites reused:** Stage 0 exact pins and floor evidence (`spike/report.md`), including corrected pagination fixtures, per-session accounting, event filter and callback transport proof.

## Files created (Stage 1)

- Tooling/build: `tsconfig.json`, `vitest.config.ts`, `src/types/css.d.ts`, `scripts/build.mjs`, `scripts/verify-manifest.mjs`, `scripts/smoke-install.mjs`, `docs/STAGE_1_REPORT.md`.
- Shared: `src/shared/{contracts,coverage,metrics}.ts`.
- Service: `src/service/{env,auth,migrate,store,opencode,schemas,source,ingest,live,reconcile,emit,api,main}.ts`.
- Panel: `src/panel/{main,host,summary,components}.ts`, `src/panel/styles.css`, `panel/index.html`, built `panel/main.js`, `panel/main.css`, `service/main.js`, `dist/extension/`.
- Tests: `test/unit/{metrics,api,live-transport}.test.ts`, `test/contract/opencode.test.ts`, `test/integration/live-step.test.ts`, `test/panel/summary.test.ts`.
- Evidence/report: `docs/STAGE_1_REPORT.md`, `docs/STAGE_1_REPORT.md`.

## Owner-approved reduced real-host gate

The **owner explicitly approves** a reduced Stage 1 real-host exit: real isolated 2.7.3 safe allowed-GET + filtered-SSE acceptance plus the existing fake live-step integration. **No prompts, sessions, tools, permissions, config, workspace files, or new inference were created.** All host work was read-only toward OpenCode; the only host-side changes were installing/enabling the extension in the isolated profile.

Evidence:
- `spike/report.md` (refreshed this run): real floor allowed GET `/api/session?parentID=null&order=desc&limit=100` → **200**, additional real session/message reads in `realCaptures`; filtered `/api/event` → **200** with **no** `session.usage.recorded` and **no** delta types; health timeline 5×503 before storage init then 200 with 0 upstream/SSE before readiness.
- `docs/STAGE_1_REPORT.md`: **verdict PASS** — run with a **fresh isolated profile** (`...\oc273-sandbox\stage1-smoke\userdata` / `data`, recreated on every run), so the built `dist/extension` folder-install returned a real **201** (`installStatus: 201`), not a 409 already-installed; capabilities `service`+`opencode` granted (200), `/api/guests/ai-metrics/service/status` → `{"status":"ready"}`, catalog row enabled with `keepRunning:true`, and the extension's panel iframe mounted. Evidence file records `freshProfile` and `installStatus`.
- `test/integration/live-step.test.ts`: fake upstream live step → DB → summary API, duplicate-event dedupe, no content canaries.

## Architect findings addressed

1. **Persistent final-step dedupe.** `LiveCapture.completedReads` is keyed by `sourceId:sessionId:messageId` for the process lifetime (see item 8) and `Store.hasStep()` checks persisted steps before any fetch; the map is no longer generation-scoped. The integration test counts upstream message reads and asserts it stays at **1** after a second `session.step.ended`.
2. **Atomic final-step commit.** `Store.commitFinalStep()` validates `currentGeneration()` immediately before and inside a single `BEGIN IMMEDIATE` transaction covering step, tools, session activity/index metadata and aggregate invalidation. `upsertSession()` now takes an `expectedGeneration` and throws `GenerationMismatch` on change; `reconcile.ts` re-captures and passes it. Activity is taken only from real message timing (`completed ?? created ?? null`) — **no `Date.now()` fallback**.
3. **Metrics/cost.** `aggregateSteps()` now uses independent matched cohorts: generated TPS (output+reasoning), visible TPS (output), cache rate (input+cache read+cache write), and stream coverage (valid durations **including zero**) with TPS cohorts requiring duration > 0. Summary aggregates `Store.allSteps()` (no 20-step limit). Cost coverage is **cost-known steps / total indexed steps for the indexed fallback** and **1/1 for a cumulative snapshot** (item 7); explicit `0` remains `value: 0`, missing stays `null`; the fallback is labeled **`Indexed recorded cost`** via `SummaryDTO.costLabel`, never "Session recorded total". New partial-cohort, zero-duration and cost-coverage tests added.
4. **Transport/capture state.** SSE uses one resettable inactivity timer cleared on every chunk and in `finally`, and holds one of the two global upstream slots via `OpenCodeClient.acquireSlot()`. JSON reads use a header timeout cleared on response plus a resettable body idle timer and the 8 MB cap. Single-message reads fall back to the required message-list route. SSE now starts **before** the initial resync; `captureState` reaches `live` only after the first generation-checked commit and a completed resync (`onFirstCommit`/`maybeLive`).
5. **Real-host exit.** See the owner-approved reduced gate above.

### Final blockers (second correction round)

6. **Cache rate.** `cacheReadSum` now accumulates inside the cache-valid cohort (input + cache read + cache write known and denominator > 0) and is divided by `cacheDenominator`; a cache-valid step with missing `reasoning` is asserted to contribute both numerator and denominator.
7. **Cumulative cost coverage.** With `session_cumulative` present the API uses `measure(cost, 1, 1, historyComplete)`; step-known/total coverage applies only to the indexed fallback. `test/unit/api.test.ts` covers cumulative with missing step cost, partial fallback, explicit zero, and unavailable.
8. **Source-namespaced dedupe.** `completedReads` and `inFlight` keys are `${sourceId}:${sessionId}:${messageId}`; generation remains only the stale-batch guard. A test fires the same event across two generations and asserts one upstream read.
9. **Regression/transport.** JSON readers are cancelled in `finally` on timeout/cap/parse failure; fallback runs only for `NOT_FOUND`/`SOURCE_UNAVAILABLE` optional-route failures and follows `cursor.next&limit` without `order` until found or exhausted. Tests cover generation-mismatch rollback, two-slot SSE/global limits, resettable inactivity, cap cancellation, and fallback pagination.
10. **Real-host proof.** The smoke script now recreates a fresh isolated profile each run; `docs/STAGE_1_REPORT.md` records `installStatus: 201`, `freshProfile`, service `ready`, and the mounted panel frame. This report is reconciled to that file.
11. **Final three blockers.** `inFlightKey` is the source-namespaced `dedupeKey` alone (generation is only the stale-batch guard). Same-generation concurrent events coalesce to one upstream read; a cross-generation event is handled by item 12. `test/unit/live-transport.test.ts` forces a mid-transaction `upsertSession` failure and verifies no step/tool/session/aggregate-version change survives, and explicitly exercises both generation checks. New `OpenCodeClient` JSON transport tests cover stalled and oversized fake streams, asserting `reader.cancel()` and slot release/subsequent acquisition; existing SSE tests remain.
12. **Stale-dedupe race (final).** Each in-flight entry stores the generation that started it. A second event with the same source/session/message key but a newer generation chains a fresh `fetchAndCommit` after the stale read settles; the stale read still discards its batch via its generation check. Test: generation 1 fetch is deferred, generation 2 arrives, generation 1 is released stale, and exactly **one** generation-2 fetch commits (2 total reads, 1 commit).

## Commands and results (final run)

| Command | Result |
|---|---|
| `npm run typecheck` | PASS — no TypeScript errors |
| `npm test` | PASS — **6 files / 34 tests** |
| `npm run build` | PASS — `panel/main.js`, `panel/main.css`, `service/main.js`, `dist/extension` |
| `npm run verify:manifest` | PASS — floor SDK 2.7.3 manifest, opencode service, artifacts present |
| `npm run smoke:install` | PASS — `dist/extension` is folder-installable |
| `npm run check` | PASS — all of the above in sequence |
| `see spike/report.md` | PASS — refreshed real floor allowed GETs/SSE + evidence/fixtures |
| `node docs/STAGE_1_REPORT.md` | PASS — fresh-profile built-artifact install (201)/service-ready/panel smoke |

The only output noise is a Vite config-loader warning for `vitest.config.ts`; harmless.

## Gate status

| Gate | Status | Note |
|---|---|---|
| Stage 1 exit (PLAN §11 item 17) | **PASS** (reduced real-host gate owner-approved) | fake live-step integration + real floor reads/SSE + built-artifact host smoke |
| RB-01 / RB-02 / RB-04 | `pass` from Stage 0 | unchanged |
| RB-03 Windows | `pass` from Stage 0 | unchanged |
| RB-03 cross-platform | **pending-release** | macOS/Linux evidence still owed |
| RB-05 / RB-06 / RB-07 / RB-08 | **pending-release** | no Stage 1 claims |

## Known limitations (intentional for Stage 1)

- `scope` other than `own` is rejected with `SCOPE_NOT_READY`; tree/backfill/recent picker are Stage 2.
- No history backfill, cursors, turns, tool percentiles, retry/failure tables, breakdown routes, or settings/clear routes yet.
- `live.ts` has filtered SSE, generation tagging, deduplicated bounded final reads and a fallback message-list read, but not full negotiation/backoff/resync/watch leases/event-gap state (Stage 4).
- Emitter throttling is a simple 1 s per-session guard; full global limits are Stage 4.
- Panel shows summary tiles only; steps, breakdowns, tools, failures, settings, and full-page view are Stage 5.
- Real-host smoke did not generate a live assistant step (that would require a prompt/session mutation); live-step behavior is covered by the fake integration.

## Exact evidence required before Stage 2

1. Start from this tree with `npm run check` green and built artifacts present.
2. Reuse `spike/fixtures/*` pagination fixtures when implementing `backfill.ts` (desc/asc `cursor.next&limit`, reverse `previous`, 400 on cursor+order, non-sticky limit, terminal cursors, restart continuation).
3. Preserve scope contract: `own` = this session; `tree` = highest reachable root plus descendants, counted once.
4. Keep RB-03 cross-platform and RB-05/06/07/08 `pending-release` until their §9.4 evidence exists.

**Stage 1 verdict: PASS — stopping at the Stage 1 gate.**

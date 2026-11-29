# HungerG Free — bugfix final review

Verdict: **Request changes**

## Critical

1. `src/service/api.ts:587-588` — `summaryRoute()` passes the camelCase DTO returned by `Backfill.findJobForSession()` through `jobDto()`, which expects a snake_case DB row. `SummaryDTO.backfillJob` loses identity/scope/mode and zeroes progress/timestamps. Return the DTO directly or map raw rows exactly once; add a real Backfill summary-route test.

## Warnings

2. `src/service/backfill.ts:253-265,278-287` — resumed jobs start from persisted `sessionsCompleted` and then increment for every member again, allowing counts above total. Persist completed member identities/checkpoints or reconstruct safely; add tree/post-pause resume tests.
3. `src/service/backfill.ts:87-93,137-161` — every request for an active job calls `queueRun()`, so duplicate queued runs can resume/retry after the original pauses/fails. Make scheduling idempotent per job; only explicit paused resume queues work.
4. `src/service/backfill.ts:579,322-329` — ancestor `PARENT_UNAVAILABLE`, `PARENT_CYCLE`, and ancestor `DEPTH_LIMIT` become terminal failed jobs instead of paused/incomplete. Keep selected-session `NOT_FOUND` terminal.
5. `src/service/backfill.ts:305-321,463-472` — full chain/history can be marked complete before the dirty queue pauses the job. Finalize completeness only after all conditions or reopen it on pause.
6. `src/service/backfill.ts:582-609` — BFS depth resets to zero for every ancestor. Start from highest root with actual depths or initialize ancestor-relative depths.
7. `src/service/backfill.ts:164-176,359-371` — a new recent attempt after a completed recent job can retain the stale completed chain if the new attempt fails. Delete `messages:recent` for every new attempt except active coalescing/completed automatic no-op.
8. `src/service/backfill.ts:463-472` — newest-tail validation is outside the monotonic cap ladder. Tail-only 413/8 MB must use the same degradation and retain last valid full cursor.
9. `src/panel/history.ts:113-114` — status fallback can display another session/scope job. Prefer tracked job, then selected summary job, then only matching status job.
10. `scripts/smoke-real-host.mjs:37-70` — operator URL is used directly and redirects are followed. Enforce HTTP loopback hostname and `redirect:'error'`; add rejection tests.

## Suggestions

- `src/panel/main.ts:86-107`: do not poll a POST-returned job already completed/failed/paused.
- `docs/BUGFIX_IMPLEMENTATION_REPORT.md:108`: align smoke wording with final DTO/zero-value behavior.
- `scripts/smoke-real-host.mjs:42-45`: reject future `startedAt`.

## Missing tests

Real Backfill summary DTO mapping; active coalescing followed by failure/pause; resumed counters; selected/ancestor 404/cycle/depth; dirty-queue completeness; completed recent then failed new recent; tail-only cap; panel job relevance/terminal-on-arrival; genuine out-of-order POST; smoke loopback/redirect; null archived/deleted rendering; explicit new private discover arguments in older tests.

## Areas considered correct

Fail-closed decoders/call sites, canonical current-first pagination and synthetic `limit=1` cursor, source-generation cursor binding, exact readiness/resync ownership, v7 columns/indexes/current pointer/error normalization, static panel error labels/privacy canaries.

## Release readiness

Not release-ready. Fix critical/warning findings, add regressions, regenerate built artifacts, rerun all hermetic/build/install/artifact/perf tests. Real-host smoke remains separately blocked; RB-08 stays accepted-deviation.

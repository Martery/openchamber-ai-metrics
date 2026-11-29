# Stage 3 Report — Metrics Completeness

- **Date:** 2026-11-28
- **Scope:** Stage 3 only (PLAN.md items 22–23). No Stage 4+ work, no commits, no pushes.
- **Prerequisites:** Stage 2 tree with `npm run check` green; Stage 0 floor evidence and corrected pagination fixtures.

## Files created / extended

- New: `src/shared/tools.ts`, `src/shared/turns.ts`, `src/shared/retries.ts`, `src/shared/cost.ts`,
  `src/panel/breakdowns.ts`, `test/unit/stage3-metrics.test.ts`, `test/integration/stage3.test.ts`,
  `docs/STAGE_3_REPORT.md`.
- Extended: `src/shared/metrics.ts` (full golden/aggregate coverage), `src/shared/contracts.ts`
  (breakdown/turn/tool/retry/reconciliation DTOs), `src/service/migrate.ts` (schema v3: user boundaries,
  compaction usage, retry/execution events), `src/service/store.ts` (atomic extras, tool/turn/retry/
  compaction/execution readers), `src/service/ingest.ts` (user/compaction/retry extraction),
  `src/service/backfill.ts` (extras committed with each generation-checked page), `src/service/live.ts`
  (retry/execution events), `src/service/schemas.ts` (event IDs/errors), `src/service/api.ts`
  (breakdowns route, richer steps, accounting reconciliation), `src/panel/{summary,main,styles}.ts/css`.

## Implemented surface

- **Turns**: user messages are persisted as boundaries; turns are reconstructed with a partial flag for the open tail and assistant steps are assigned by time boundary.
- **Tools**: queue/run timing, status (completed/error/running/streaming), unexecuted tracking, success rate excluding unfinished, nearest-rank p50/p95, overlapping-run union per step, and after-stream residual that is unavailable when an executed tool with invalid timing could overlap `[streamed, completed]`.
- **Retries/failures**: live `session.retry.scheduled` and execution events are deduplicated by event ID/semantic key; failed steps, failed executions, failed tools and interruptions are separate counters with the required coverage notice.
- **Breakdowns**: `GET /v1/session/:id/breakdowns?kind=agents|models|tools|failures` with `nextCursor`/`overflowCount`.
- **Data quality**: invalid rates (>5,000 tok/s or non-finite) are omitted and counted; exposed in steps/summary.
- **Cost accounting**: assistant-recorded, compaction-recorded, session-cumulative and unattributed remainder are separate; fixed caveat "provider-reported or catalog estimate, not invoice truth"; discrepancy warning above max($0.01, 1%); no synthetic allocation.
- **Panel**: adds accounting reconciliation, tool occupied/other-after-stream, data quality, failure counters and agent/model/tool/failure breakdown tabs, preserving Stage 2 scope/history controls.

## Gate evidence

| Command | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npm test` | PASS — **15 files / 81 tests** |
| `npm run build` | PASS — built IIFE panel + CJS service + CSS |
| `npm run verify:manifest` | PASS — floor SDK 2.7.3 manifest |
| `npm run smoke:install` | PASS — folder-installable layout |
| `npm run check` | PASS — full sequence |
| `see spike/report.md` | PASS — safe isolated 2.7.3 allowed GET (200) and filtered SSE (200) with no `session.usage.recorded` and no deltas; no OpenCode mutation |

Golden fixtures: both SPEC §20.1 steps (combined prompt 2,100 / total 2,800, avg TTFT 350 ms, generated TPS 250, visible TPS 600/2.8, after-stream 1,600 ms, cache hit rate 500/2,100); percentile fixture `[10,20,30,40,100]` → p50 30 / p95 100; tool union `[3600,4300]` = 700 ms and other-after-stream 800 ms; invalid-rate and residual-invalidation branches.

Integration: fake upstream with mixed user/assistant/compaction messages plus tool and retry data verifies persisted boundaries, tools, retries, compaction cost, reconciled accounting (assistant 0.02 + compaction 0.005 vs session 0.05 → remainder 0.025), and all four breakdown routes.

### Architect findings (all six addressed)

1. **Turns**: grouped per session; deterministic IDs are `sessionId:userMessageId`; the first turn is partial when assistant activity predates its user boundary; history completeness derives from coverage/known snapshots, not assistant-step count. Own/tree and partial-first-turn tests added.
2. **Retries/failures**: live events persist `assistantMessageID`, attempt and scheduled time; dedupe uses both event ID and the full semantic key shared with historical retry objects; coverage defaults incomplete unless event coverage is proven. Live/historical duplicate and partial-coverage tests added.
3. **Cost**: assistant and compaction record coverage is known/total; missing cost is never added as zero; remainder is unavailable until both indexed sources are complete; provenance exposes `costSource`, `costKind` and cumulative `observedAt`; tree uses `Sum of session recorded totals`. Missing-cost and partial-tree tests added.
4. **Breakdowns**: `generatedTokens` is `output+reasoning` over the matched cohort, not total tokens; cursors bind to the requested `kind`; metric and cost coverage feed `partial`. Cross-tab cursor and generated-vs-total tests added.
5. **Tool occupancy**: total-union availability is separate from residual availability; the valid union is retained with partial coverage when some timing is missing, and only the residual is invalidated; unexecuted calls are excluded from success/duration cohorts. Partial-tool-timing tests added.
6. **Data quality**: `invalidRateCount` was renamed to `dataQualityCount` throughout DTOs, metrics and reports, matching its rate-anomaly semantics.

### Final blockers (all addressed)

1. **Turns**: synthetic deterministic partial turn for leading unassigned assistant activity; open-tail partialness is per session via a complete-session set; `endedAt` prefers completion timestamps. Leading-unassigned and mixed-completeness-tree tests added.
2. **Cost**: complete when `known === total && historyComplete`, including empty cohorts; a complete empty sum is known zero; indexed fallback uses assistant+compaction record counts/totals rather than source-count × 2. Empty-cohort tests added.
3. **Breakdown tokens**: `generatedTokens`/`totalTokens` are nullable and preserve `null`; `partial` derives from all presented metric coverages plus cost/history. All-token-fields-missing test added.
4. **Tool occupancy**: valid `totalUnionMs` is summed across all steps with incomplete coverage exposed; only the residual is invalidated. API-level partial-tool aggregate test added.
5. **Panel label**: "Invalid-rate count" renamed to "Data quality count."
6. **Store-level retry dedupe**: real Store test proves a live retry dedupes against historical rows by semantic key while a new attempt is retained.

### Final two blockers (fixed)

- **Cost**: effective assistant/compaction values are derived first — a recorded value when present, otherwise zero only when the cohort has `total === 0` and history is complete, otherwise `null`. Effective values feed the remainder calculation and DTOs; no-compaction complete cohorts resolve to a known zero remainder, while incomplete empty history stays unknown. Tests adjusted and extended.
- **Tool occupancy**: completeness now requires every step's `totalAvailable`, not merely a non-empty union; valid unions are still summed across all steps with partial coverage exposed. Added a two-step test with one valid interval and one unresolved executed tool.

## Gate status

| Gate | Status |
|---|---|
| Stage 3 exit (PLAN §11 items 22–23) | **PASS** — AC-02/03/06/07 golden and unit evidence |
| RB-01 / RB-02 / RB-04 | `pass` from earlier stages, unchanged |
| RB-03 Windows | `pass`; cross-platform **pending-release** |
| RB-05 / RB-06 / RB-07 / RB-08 | **pending-release** |

## Known limitations

- Reconstructed turns depend on persisted user-message boundaries; sessions indexed before Stage 3 have no boundaries and show no turn IDs until re-backfilled.
- Historical retries remain potentially incomplete (no event replay); the required coverage notice is displayed.
- Tool p50/p95 use nearest rank; no chart library, consistent with the spec.
- No 2.8 optional cumulative host fields yet (Stage 5); no full recovery/watch leases (Stage 4).
- Real-host smoke was read-only; stage 3 behavior is proven with golden fixtures and fake upstream because generating turns/retries would require session mutations.

## Remaining evidence before Stage 4

1. Keep `npm run check` green and built artifacts present.
2. Preserve scope/history behavior and global cursor invalidation when adding recovery code.
3. Keep RB-03 cross-platform and RB-05/06/07/08 `pending-release`.

**Stage 3 verdict: PASS — stopping at the Stage 3 gate.**

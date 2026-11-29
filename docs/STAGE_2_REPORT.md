# Stage 2 Report — History, Tree and Scopes

- **Date:** 2026-11-28
- **Scope:** Stage 2 only (PLAN.md items 18–21). No Stage 3+ work, no commits, no pushes.
- **Prerequisites:** Stage 1 tree with `npm run check` green; Stage 0 corrected pagination fixtures and floor evidence.

## Files created / extended

- New: `src/shared/cursors.ts`, `src/shared/tree.ts`, `src/service/backfill.ts`,
  `test/unit/tree.test.ts`, `test/unit/cursors.test.ts`, `test/unit/api-pages.test.ts`,
  `test/integration/backfill.test.ts`, `docs/STAGE_2_REPORT.md`.
- Extended: `src/shared/contracts.ts` (scope, page, tree/session/job/settings DTOs, `HistoryCoverage`),
  `src/service/store.ts` (jobs/sync_state/settings, bounded step pages, generation-checked backfill batch commit,
  session history state, clear-all), `src/service/migrate.ts` (schema v2 adds `jobs`),
  `src/service/api.ts` (all Stage 2 routes), `src/service/main.ts` (backfill lifecycle + POST/PUT bodies),
  `src/panel/{main,history,host}.ts`, `src/panel/styles.css`.

## Implemented surface

- **Backfill** (`backfill.ts`): `recent` (one newest page, always partial) and `full` (initial `order=desc&limit=N`, then `cursor.next&limit=N` without `order`, terminal tail re-read), ≥100 ms page yield, page-size reduction 50→10→1 on cap/413 with chain invalidation and dedupe, generation captured per page and whole-batch discard, final-tail + descendant reconciliation, idempotent start/resume, pause/cancel preserving cursors, and startup resume only for jobs active within the 10-minute watch lease.
- **Tree/scopes** (`tree.ts`): parent-authoritative root resolution, depth guard 64, cycle/orphan markers, archived-inclusion policy, deleted descendants tombstoned but metrics retained, own/tree session membership, and tree-inclusive step counts without double-counting.
- **API**: `/v1/sessions` (recent picker, default 20 / cap 100), `/v1/session/:id` with `scope=own|tree`, `/steps`, `/tree` (default 100 / cap 200, `overflowCount`), `POST /backfill`, `POST /backfill/cancel`, `/v1/jobs/:id`, `GET/POST /v1/settings`, `POST /v1/data/clear` (confirmation token). All list responses are bounded `{items,nextCursor,overflowCount}`; cursors are opaque base64url bindings of source/scope/settings/revision and reject numeric offsets.
- **Coverage/partial history**: summary reports `HistoryCoverage {mode, archivedIncluded, discoveredSessions, completeSessions, indexedSessions, complete}`; history is `complete` only when every discovered session's chain is complete and the tail is stable.
- **Panel**: session picker, scope toggle, recent/full backfill controls, pause, coverage line, and a bounded tree list. No Stage 3 metric completeness was added.

## Gate evidence

| Command | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npm test` | PASS — **12 files / 65 tests** |
| `npm run build` | PASS — `panel/main.js`, `panel/main.css`, `service/main.js`, `dist/extension` |
| `npm run verify:manifest` | PASS — floor SDK 2.7.3 manifest |
| `npm run smoke:install` | PASS — folder-installable layout |
| `npm run check` | PASS — full sequence |
| `see spike/report.md` | PASS — safe isolated 2.7.3 reads (`GET /api/session?parentID=null&order=desc&limit=100` → 200) and filtered SSE 200 with no `session.usage.recorded` and no deltas; no OpenCode mutation |

Notable tests:
- Backfill integration uses real sanitized message IDs from `spike/fixtures/desc-messages.json`: `cursor.next&limit` continuations never include `order`, pages are strictly older with zero overlap, terminal tail is stable, tree membership is root+2 children with 10 disjoint indexed steps and complete coverage.
- Generation change mid-backfill produces `STALE_BATCH` with no committed steps; upstream 413 causes page size 50→10 and completes.
- Tree unit tests cover cycle/orphan, archive filtering, deleted markers, and disjoint tree counts. Cursor unit tests reject offsets and tampered bindings. API page tests verify picker/tree pagination, `overflowCount`, and bound cursors.

## Final architect findings (all six addressed)

1. **Lifecycle**: `Backfill.activeRuns` enforces one runner per job; repeated start/resume coalesces, `findActiveJob` selects an active job regardless of `recent`/`full` mode, cancel accepts scope from body or query (panel sends it in the body), and cancellation is checked during discovery and every page. Tests cover start/resume/pause/cancel for `own` and `tree`.
2. **Full completion**: generation is captured and checked after the tail read and before completeness is saved; the first successful page head survives 413 fallback; completeness requires every chain complete, a stable tail, and an unchanged descendant set; new children are backfilled and leave the tree partial. Tests cover stale tail, unstable tail, changed child set, and 413 completion.
3. **Idempotence/activity**: `indexedCount` counts distinct newly indexed message IDs inside the generation-checked transaction, and activity comes from real user/assistant message timestamps (never `time.updated`). Tests cover duplicate pages and restart-resume counts.
4. **Revisions/order**: per-session and global aggregate revisions bump in the same backfill transaction; opaque cursors bind to the correct scope revision (`global`, `session:<id>`, `tree:<id>`); tree steps are globally sorted with deterministic message-ID tie-breaking. Tests cover cursor invalidation and cross-session ordering.
5. **Live lifecycle**: `session.created/deleted/archived/unarchived` are handled; root deletion tombstones all locally known descendants in one generation-checked transaction while retaining metrics, and affected summaries are invalidated. Integration test covers create/archive/unarchive/delete with metric retention.
6. **DTO contract**: tree depth is real ancestry depth; cumulative completeness derives from coverage, known snapshots and history completeness; `historyCoverage` prefers `full` over `recent`; tree cost label is `Sum of session recorded totals`. Tests cover grandchild depth and partial snapshot coverage.

### Final five blockers (all addressed)

1. **Completion after the last yield**: the generation is re-checked immediately before persisting job/completeness; tree membership is recomputed from a fresh discovery and compared by **both** ID set and parent map, and any change pauses the tree. Tests cover a generation change after the final yield and a same-ID reparent.
2. **User-only activity**: session activity and index metadata are updated when assistant rows **or** real activity timestamps exist; `indexedCount` counts only distinct new assistant message IDs. A user-only-page test asserts activity updates with zero indexed steps.
3. **Cursor invalidation**: all panel list cursors bind to the single global revision, bumped by backfill page commits, session lifecycle events and cumulative reconciliation. Tests cover descendant-only backfill and lifecycle invalidation.
4. **Tombstones**: discovery inherits `deleted` from known/persisted ancestors, so a child discovered after its parent's deletion is inserted tombstoned; delete events commit with the event's captured generation. Tests cover delete-then-discover-new-child and stale delete events.
5. **Cost completeness**: cost coverage completeness is `costKnownAll && historyComplete`, independent of cumulative token completeness; a known-cost/missing-token test asserts complete cost coverage with unavailable tokens.

### Global cursor invalidation (final blocker)

All panel list cursors bind to the single global revision. It is now bumped atomically by: backfill page commits, live final-step commits (`commitFinalStep`), source-generation changes (`SourceState.bump`), **restart/source resolution in the `SourceState` constructor**, lifecycle/reparent/tombstone events, cumulative reconciliation, and discovery-only tree membership changes. Discovery upserts and their global bump now share one `commitDiscoveryMembership` transaction; inherited tombstone transitions count as membership changes and cannot escape invalidation. `test/unit/cursor-invalidation.test.ts` covers live-step, source-bump, restart, atomic-failure rollback, tombstone-transition and discovery-only invalidation.

## Gate status

| Gate | Status |
|---|---|
| Stage 2 exit (PLAN §11 items 18–21) | **PASS** |
| RB-01 / RB-02 / RB-04 | `pass` from earlier stages, unchanged |
| RB-03 Windows | `pass`; cross-platform **pending-release** |
| RB-05 Source-switch atomicity | test exists (`STALE_BATCH` discard) but status stays **pending-release** until full integration evidence |
| RB-06 / RB-07 / RB-08 | **pending-release** |

## Known limitations

- No Stage 3 metric completeness: turns, tool timing, retries/failures, breakdown routes, and full cost accounting remain deferred.
- `reconcile` is unchanged from Stage 1; execution-driven safety reconciliation and watch leases are Stage 4.
- Real-host smoke was read-only; no backfill was run against the live floor host because that would require session data creation, which is prohibited here. Real fixtures + fake upstream cover the backfill paths.
- Descendant discovery uses read-only session-list routes; fork edges are ignored as required.

## Remaining evidence before Stage 3

1. Keep `npm run check` green and built artifacts present.
2. Preserve scope semantics (`own` = session, `tree` = root + descendants, each counted once) when adding metric routes.
3. Consume `historyCoverage` and `scopeSessionIds` for metric rollups rather than re-deriving tree membership.
4. Keep RB-03 cross-platform and RB-05/06/07/08 `pending-release`.

**Stage 2 verdict: PASS — stopping at the Stage 2 gate.**

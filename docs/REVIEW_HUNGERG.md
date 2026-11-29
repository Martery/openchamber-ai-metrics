# HungerG Free Final Review

Verdict: **Request changes**

Read-only static review of source, tests, scripts, reports, and key built-service paths. Tests were not rerun; no files modified, committed, or pushed.

## Critical findings

1. **Source switches never create a new source namespace** — `src/service/source.ts:11-19,43-57`; `src/service/main.ts:124-135`. `sourceId` is loaded once and never rotated. Anchor changes only set `changed=true`, so old/new OpenCode records blend under one `source_id`. Create/persist a new namespace on mismatch/ambiguity, switch readers/writers/jobs/cursors, and generation-check initial resolution.
2. **Older session observations overwrite newer metadata/cumulative tokens** — `src/service/store.ts:106-117,167-186`. Only cost is guarded; parent/project IDs, token components, and observation timestamps are unconditional. Guard whole cumulative and metadata groups; add out-of-order tests.
3. **Retention deletes unknown activity** — `src/service/store.ts:158,632-647`; `src/service/backfill.ts:234-245`. Null activity becomes epoch 0; backfill uses every message role. Preserve null and use only allowed user/assistant/execution activity.
4. **CAP/413 can delete cursor state before generation check and removes both chains** — `src/service/backfill.ts:207-226`; `src/service/store.ts:540-542`. Check generation before mutation and invalidate only the current directional chain transactionally.
5. **Capture can report live without a generation-checked commit** — `src/service/main.ts:94-104,120-135,192-194`. `firstCommit` is unused; clear completes initial resync immediately. Require first commit + resync done + live readiness.
6. **Transport failure classes/permissions conflated** — `src/service/opencode.ts:86-109`; `src/service/live.ts:194-215`. JSON inactivity reports cap; SSE headers can stall forever; 403 can become history-only. Distinguish errors, time SSE headers, stop reads on 401/403.
7. **Unreadable final/interrupted steps lose semantics** — `src/service/live.ts:480-568`; `src/service/ingest.ts:5-33`; `src/service/api.ts:345,541`. Persist event-derived partial metrics when final message unreadable; preserve interrupted separately from failed/completed.
8. **RB-08 panel evidence measures empty summaries** — `spike/perf-harness.mjs:248-285,339-341`; `docs/STAGE_6_REPORT.md:24-32`. Seed populated trees and metadata-known cold chats; measure actual panel refresh/render or relabel/withhold pass.
9. **Root/scope contracts inconsistent** — `src/service/api.ts:147-160`; `src/service/emit.ts:7,34-41`; `src/service/api.ts:550`; `spike/perf-sampler.mjs:26-30`. Picker must return roots/orphans, hints throttle by resolved root, and tree aggregate version must change on child updates.
10. **Traversal caps falsely signal completion** — `src/service/backfill.ts:364-386`; `src/service/live.ts:326-373`. Remove 100-page descendant and 200-page resync caps or convert exhaustion to explicit partial/resync-required continuation.
11. **2.8 mismatch badge compares wrong total** — `src/panel/host-tokens.ts:47-53`; `src/service/api.ts:462-470`. Compare host cumulative tokens to complete message-derived total, not cumulative snapshot-preferred summary total.
12. **Privacy evidence narrower than reported** — `test/privacy/canaries.test.ts:120-135`; `docs/STAGE_4_REPORT.md:43`. Add tools/failures/job DTO scans and a real captured log sink.

## Suggestions

- Label cost as **Recorded cost** on all surfaces; prevent theme-only `onReady` from overriding a user-selected historical chat.
- Reconcile README web/server-hosted support exclusion with SPEC.
- Add `verify:artifacts` to `npm run check`; ignore SQLite/WAL and spike scratch patterns.

## Missing tests

Source mismatch/restart namespace isolation; stale snapshot merge; generation change during CAP/413; no live before first commit; SSE header stall and 401/403/distinct errors; unreadable/interrupted steps; root hint throttling/tree versions/root picker; >200 resync and >100 descendant pages; populated performance and real render; 2.8 message-derived mismatch; omitted privacy DTO/log surfaces.

## Release readiness

Not release-ready. Resolve critical defects and rerun verification. Pending external evidence remains macOS/Linux RB-03, real 2.8 `ctx.session.tokens`, RB-05/06 owner promotion, commit/push authorization, and non-gating RB-09.

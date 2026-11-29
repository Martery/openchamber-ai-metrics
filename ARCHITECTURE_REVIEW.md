# Architecture Review — OpenChamber AI Metrics

- **Review date:** 2026-11-27
- **Verdict:** **Approve with changes**
- **Spec reviewed:** `SPEC.md`
- **Floor contract:** OpenChamber 2.7.3 + OpenCode 2.3.2

## 1. Verdict summary

The architecture is approved to proceed after the requested corrections. All critical corrections, warnings, and practical suggestions have been applied directly to `SPEC.md`.

Implementation should begin with the contract spike described in section 21 of the spec. Release remains blocked until the floor-host, storage, accounting-scope, transport, source-switching, privacy, and resource-budget checks listed in section 6 of this review pass.

No implementation code was created. `README.md` and `.gitignore` were not changed. Nothing was committed or pushed.

## 2. Critical corrections applied

| ID | Correction | Where applied in `SPEC.md` |
|---|---|---|
| C1 | Removed `session.usage.recorded` from the required filter and all live auxiliary attribution. Cumulative reconciliation now uses `session.usage.updated` plus `Session.Info.cost`/`tokens`; compaction is derived from messages; title/generate attribution is explicitly unavailable. | Sections 4.3, 8.8, 9.3, 10.1, 11.3, 12.1, AC-04, AC-06, tests, assumptions/questions |
| C2 | Separated assistant-recorded, session-cumulative, and compaction-recorded accounting. Sessions persist cumulative cost/tokens and observation time. Own totals prefer session cumulative; tree totals sum disjoint session snapshots with coverage. `costSource` and `costKind` are defined. | Sections 8.1, 8.8, 10.1, 11.3, 12.1–12.2, 14.2, AC-06 |
| C3 | Local startup now validates env/auth/SQLite, binds authenticated loopback API, and answers `/health` within 15 seconds before any upstream read or SSE. Source resolution/capture is asynchronous with separate states. | Sections 11.1, 13, 17, AC-01, service tests |

## 3. Warnings incorporated

| ID | Warning | Resolution |
|---|---|---|
| W1 | Service routes must accept `sessionId`; `own` is that session and `tree` resolves the highest root plus descendants. | All summary, steps, breakdown, tree, and backfill routes now use `/v1/session/:sessionId`; scope semantics are explicit in section 13. |
| W2 | Directional pagination must be exact (floor-corrected). | Root/descendant lists use `parentID` + `order=desc` + `cursor.next&limit` without `order` on continuation; messages use `order=desc` or `order=asc` + `cursor.next&limit` without `order`; `cursor.previous` is reverse-only, never a backfill cursor; cursor+order returns 400; `limit` is not sticky and must be proven; `type` is single-value with local filtering or independent chains. |
| W3 | Source switching is non-atomic. | Stable source anchors and a source-generation token are required. Every resolution/backfill/live batch is discarded whole if its generation changes. Final-tail and descendant reconciliation are required before completeness. |
| W4 | Archive events and root-delete cascade were missing. | `session.archived`/`session.unarchived` are in the filter. Root deletion tombstones all locally known descendants while retaining metrics. |
| W5 | TPS numerator/denominator cohort mismatch. | Generated and visible TPS now have explicit matched cohorts requiring valid positive stream duration and known token fields; coverage is reported. |
| W6 | Exact 2.7.3 transport limits and failure classes. | Spec now states 8,000,000 bytes per transfer and 20 seconds upstream inactivity, cumulative SSE termination, and distinct handling for upstream 413, host cap, timeout, redirect refusal, and normal reconnect. |
| W7 | Only two loopback destinations are allowed. | `OPENCHAMBER_OPENCODE_URL` is read-only upstream; `OPENCHAMBER_HOST_CALLBACK_URL` is only for `createServiceHost.emit`. All other destinations are prohibited. |
| W8 | Pin the floor to OpenCode 2.3.2 and correct `Model.Ref`. | Fixtures/client behavior are pinned to 2.3.2 or use a narrow fetch adapter. `Model.Ref { id, providerID, variant? }` is normalized; `modelID` is not expected. Floor SDK compilation and optional 2.8 type guards are explicit. |
| W9 | Global service-event limits were missing. | Per-root 1-second throttling remains, with global coalescing below 30 events/s and 256,000 serialized chars/s. Intermediate hints may be dropped; metric data may not. |
| W10 | Retention must use real activity. | Persisted `last_activity_at` now comes from user, assistant, and execution activity, never `Session.Info.time.updated`. |
| W11 | Coarse tool events may contain full content. | Immediate allowlisted extraction/discard is required for `session.tool.called/success/failed`; queues contain compact identifiers only; privacy canaries include these event payloads. |

## 4. Suggestions incorporated

| ID | Suggestion | Resolution |
|---|---|---|
| S1 | Safety reconciliation without panel visibility. | A 10-minute TTL watch lease is renewed by panel requests. While active, busy watched sessions may reconcile once per 60 seconds regardless of panel visibility. |
| S2 | Bound breakdown/tree responses. | Breakdown and tree endpoints are cursor-paged, with defaults of 20 groups/100 nodes, maxima of 50/200, `nextCursor`, and `overflowCount`. |
| S3 | Model-impact thresholds are targets until benchmarked. | TPS/TTFT thresholds are measurement targets. Release gates are architectural guarantees plus CPU/RSS and latency budgets until a reproducible benchmark protocol exists. |
| S4 | Strict tool-duration availability. | p50/p95 are unavailable with zero valid durations. After-stream residual is unavailable if any executed tool with invalid timing could overlap `[streamed, completed]`. |

## 5. Remaining risks

| Risk | Severity | Current mitigation | Release blocker? |
|---|---|---|---|
| Actual 2.7.3 manifest/service/env behavior differs from current docs | High | Floor contract spike is step 1; no fallback to unsupported fields | Yes |
| `Session.Info.cost`/`tokens` is subtree-inclusive rather than per-session | High | Tree cumulative summation is explicitly blocked until verified | Yes |
| `node:sqlite` is unavailable in an Electron/service runtime | High | Validate on Windows/macOS/Linux; choose a no-postinstall alternative if needed | Yes |
| SSE filter or cursor behavior differs on OpenCode 2.3.2 | High | Pin fixtures and verify actual filter/cursor chains | Yes |
| 8 MB cap prevents reading very large assistant/tool messages | Medium | Page-size reduction, event-derived partial metrics, explicit incomplete coverage | Blocker for verifying degradation, not for accepting the limitation |
| Source fingerprint is ambiguous across server switches | Medium | Stable anchors, separate namespaces, generation tokens, whole-batch discard, visible source-change state | Yes for switch safety |
| Historical retries and title/generate usage cannot be fully reconstructed | Medium | Explicit coverage notices; no fabricated attribution | No; accepted MVP limitation |
| Exact permission/user wait cannot be separated from after-stream time | Medium | UI says **After stream** and shows tool occupied time separately | No; accepted MVP limitation |
| Model TPS/TTFT benchmark is not yet reproducible | Medium | Architectural no-impact guarantees and CPU/RSS gates; thresholds remain targets | No |
| Coarse event content leaks through logs/queues/DTOs | High | Immediate extraction/discard and canary tests across event input/content/metadata | Yes |
| Extension overlaps OpenChamber's built-in Usage/telemetry views | Low | Position around durable per-chat/subagent history and drill-down | No |

## 6. Release gates and required evidence

RB-01 through RB-08 are release blockers. RB-09 is a future benchmark gate and does not block release while it remains open.

### RB-01 — Floor host contract spike

Verify on an actual OpenChamber 2.7.3 installation:

- manifest accepts `provides: ["opencode"]`, `keepRunning`, panel/page/mobile contributions;
- service receives the documented port, token, data directory, OpenCode URL, and callback URL;
- authenticated `/health` succeeds within 15 seconds after local validation and before upstream work;
- only the two documented loopback destinations are needed.

### RB-02 — OpenCode 2.3.2 read/event/cursor contract

Verify:

- required allowed GET routes and optional single-message/active-session routes;
- exact filtered event set, including archive/unarchive, coarse compaction-ended, `session.usage.updated`, and `session.status`;
- `session.usage.recorded` is not requested;
- root and descendant `cursor.next&limit` behavior with `parentID` preserved;
- descending and ascending message `cursor.next&limit` chains, `cursor.previous` reverse behavior, cursor/order 400 in all variants, non-sticky limit, terminal cursors, and restart continuation;
- `Model.Ref.id` normalization.
- Full filtered-set acceptance, fallback-subset negotiation, required event delivery, and history-only behavior must also pass before RB-02 is marked `pass`.

### RB-03 — Local persistence runtime

Verify `node:sqlite` opens, migrates, checkpoints, and closes on Windows, macOS, and Linux under the actual host runtime without flags or native post-install builds.

### RB-04 — Cumulative accounting scope

Verify `Session.Info.cost`/`tokens` is per-session on OpenCode 2.3.2 and that `session.usage.updated` leads to a consistent cumulative snapshot. If it is subtree-inclusive, revise tree accounting before implementation proceeds beyond the thin slice.

### RB-05 — Source-switch atomicity

Pass an integration test where old source reads complete after a new source is selected. No stale batch prefix may commit, update completeness, or emit to the panel.

### RB-06 — Transport degradation

Verify and classify:

- upstream HTTP 413;
- host termination at 8,000,000 bytes;
- 20-second upstream inactivity;
- cumulative SSE cap termination and reconnect;
- redirect refusal;
- partial history and event-gap state after each failure.

### RB-07 — Privacy canaries

Pass canary tests with unique strings in:

- user and assistant text;
- reasoning;
- tool input, output/content, and metadata from messages;
- the same fields inside coarse tool events;
- raw error messages/response bodies;
- file paths and command text.

No canary may appear in SQLite/WAL, logs, queues, service events, or panel DTOs.

### RB-08 — Resource budgets

Pass the spec's CPU/RSS and panel-latency budgets under the defined live/backfill workloads. Model TPS/TTFT comparisons should be recorded but remain non-gating until RB-09 is resolved.

### RB-09 — Reproducible model-impact protocol

Before model TPS/TTFT thresholds can become release gates, agree on workload, warmup, sample size, provider/model, run order, and noise treatment. This does not block starting implementation.

## 7. Accepted MVP limitations

These are intentional and documented rather than hidden gaps:

- no `session.usage.recorded` dependency;
- no title-generation or one-off generation auxiliary attribution;
- historical retry coverage may be incomplete;
- exact permission/user wait is not measured;
- very large messages may produce partial timing/tool metrics;
- Console reconciliation remains post-MVP;
- VS Code remains unsupported;
- no transcript or tool content persistence;
- model-impact numeric thresholds remain targets until benchmarked.

## 8. Revised worker-plan recommendation

The spec now requires this order:

1. Floor contract spike.
2. Vertical thin slice from health to one session/step/summary.
3. History, tree, directional pagination, and source generations.
4. Metric and accounting completeness.
5. Recovery, transport limits, and privacy.
6. Full UX and settings.
7. Cross-platform/resource/package hardening.

This order is intended to expose host-contract incompatibilities before substantial UI or backfill work is built.

## 9. Final recommendation

Proceed with implementation using the revised `SPEC.md`. Treat the contract spike as mandatory and do not treat the extension as release-ready until RB-01 through RB-08 pass. RB-09 may remain open without blocking release if architectural guarantees and resource budgets hold.

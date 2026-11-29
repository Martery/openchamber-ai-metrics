# Stage 0 and performance summary

## Floor contract

Tested in an isolated OpenChamber 2.7.3 environment with bundled OpenCode 2.3.2 and Windows host Node v24.22.1.

| Experiment | Result |
|---|---|
| Manifest and capabilities | PASS |
| Service environment and loopback-only destinations | PASS |
| Early bind and authenticated readiness under 15 s | PASS |
| Allowlisted OpenCode reads | PASS |
| Directional message/session pagination | PASS |
| Filtered SSE without deltas or `session.usage.recorded` | PASS |
| Message/event shape and missing-vs-zero semantics | PASS |
| Per-session cumulative accounting | PASS |
| Windows `node:sqlite`, WAL, checkpoint, reopen | PASS |
| Transport classification | PASS |
| SDK callback emit and host event delivery | PASS |
| Preparatory privacy checks | PASS |

Machine-specific traces and raw captures are omitted from the public repository. Sanitized fixtures remain under `spike/fixtures/`.

## Normative pagination

- Initial descending page: `order=desc&limit=N`.
- Continue older pages with `cursor.next&limit=N`, without `order`.
- `cursor.previous` is reverse-only and is never used for backfill.
- Ascending history also continues with `cursor.next&limit=N`.
- Cursor plus `order` returns HTTP 400.
- The requested limit is not sticky; continuations resend it and use the observed page size.
- Session-list continuations preserve `parentID`.

## Gate summary

| Gate | Status |
|---|---|
| RB-01 Floor host contract | PASS |
| RB-02 OpenCode read/event/cursor contract | PASS |
| RB-03 Persistence runtime | PASS on Windows; macOS/Linux pending |
| RB-04 Cumulative accounting scope | PASS |
| RB-05 Source-switch atomicity | Pending formal promotion |
| RB-06 Transport degradation | Pending formal promotion |
| RB-07 Privacy canaries | PASS |
| RB-08 Resource budgets | Accepted deviation |
| RB-09 Model-impact protocol | Open, non-gating |

## Performance protocol

`spike/perf-harness.mjs` runs the built service against a fake loopback upstream. It measures:

- 60 seconds idle and 300 seconds live.
- 240 populated cached reads and 240 metadata-known cold reads.
- 117 event-to-service-final and 117 event-to-panel-DOM-render observations.
- Three isolated 500-page / 2,500-row backfill repetitions.
- Per-process CPU/RSS, response bytes, DTO counts, route counts, hint rates, and database/WAL/SHM sizes.

The harness fails closed on invalid OS counters and requires the exact release workload for a release verdict.

## Accepted performance deviation

Two full exact runs failed only the live-RSS ceiling:

- 67,358,720 B (64.24 MiB).
- 69,947,392 B (66.71 MiB).

All other measured budgets passed. The owner accepted this as `accepted-deviation`; AC-10 is `accepted-with-deviation`. No further rerun or speculative service change is authorized.

## Remaining external evidence

- macOS/Linux host-runtime validation.
- Real OpenChamber 2.8 `ctx.session.tokens` observation.
- Formal RB-05/RB-06 promotion.
- Web/server-hosted support validation if desired.
- RB-09 model-impact benchmark protocol, which remains non-gating.

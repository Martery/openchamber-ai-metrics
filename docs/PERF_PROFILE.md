# Synthetic memory attribution summary

- **Date:** 2026-11-28
- **Purpose:** investigate the live-RSS overage recorded by the exact performance protocol.
- **Scope:** synthetic fake-upstream diagnostics only. No real OpenCode session, prompt, tool, workspace, or configuration mutation.
- **Public-release note:** raw samples, heap snapshots, allocation profiles, local paths, and machine-specific runtime bundles are omitted from this public repository. The summary below preserves the findings without exposing those artifacts.

## Exact-run context

Both full exact runs used Windows host Node v24.22.1 and built-service SHA-256 `6233c77dd8384d0f33d4fea1167685dda5bba156edc1c0d3aeef8f09c2a97a2f` with `release.mode=exact` and `release.exact=true`.

| Run | Live peak | Result |
|---|---:|---|
| First exact run | 67,358,720 B (64.24 MiB) | 249,856 B over |
| Unchanged confirmation | 69,947,392 B (66.71 MiB) | 2,838,528 B over |

All non-live budgets passed in both runs.

## Diagnostic controls

Two additional live-only controls used the same workload and built hash:

| Control | Peak WorkingSet | Over-budget samples |
|---|---:|---:|
| Control 2 | 65,781,760 B (62.73 MiB) | 0 / 226 |
| Control 3 | 65,757,184 B (62.71 MiB) | 0 / 223 |

These controls are diagnostic only and do not supersede the exact failures.

## Attribution findings

- Prepared statements remained flat at 30 after warm-up.
- WAL growth accounted for 3,605,000 B.
- V8 heap-used growth was 4,834,136 B.
- Residual native/committed-unused/Windows working-set growth was 3,101,038 B.
- Largest sampled allocation function: Node/Undici `join`, 111,824 B.
- No sampled application allocation function reached 249,856 B.
- Heap constructors were dominated by V8 code/bytecode/runtime structures, not per-step DTO growth.
- Native attribution was incomplete because elevated ETW/WPR and VMMap were unavailable.

## Decision

No concrete safe application allocation site was identified. The owner accepted the RSS overage as a deviation. No speculative cache, dedupe, SSE, checkpoint, DTO-cache, or Node-flag change was made, and no further rerun is authorized.

See `docs/RELEASE_DECISION.md` for the accepted status.

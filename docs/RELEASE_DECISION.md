# Release decision — accepted deviation

- **Date:** 2026-11-28
- **Decision owner:** repository owner
- **Public-release note:** machine-specific raw diagnostics are omitted. The measurements and decision are preserved in sanitized form.

## Decision

The owner accepts the live-RSS overage above 64 MiB as a documented deviation rather than authorizing further performance work.

| Item | Status |
|---|---|
| RB-08 Resource budgets | `accepted-deviation` — not `pass` |
| AC-10 Performance | `accepted-with-deviation` |
| RB-07 Privacy canaries | `pass` |

## Evidence summary

- First exact run: live peak **67,358,720 B** (64.24 MiB), 249,856 B over.
- Unchanged exact confirmation: live peak **69,947,392 B** (66.71 MiB), 2,838,528 B over.
- Both used host Node v24.22.1 and built-service SHA-256 `6233c77dd8384d0f33d4fea1167685dda5bba156edc1c0d3aeef8f09c2a97a2f`.
- All other measured CPU, RSS, latency, cached/cold, backfill, hint, DTO, and count budgets passed.
- Synthetic attribution found no concrete safe application allocation site and does not supersede the exact failures.

## Authorization

- No further performance remediation, service change, or rerun is authorized.
- The deviation is not averaged away or relabeled as a pass.
- Deferred work is in `TODO.md`; future strands are in `FUTURE_SPEC.md`.
- No unsupported external evidence is claimed.

# NVIDIA Nemotron 3.5 Super VL — bugfix final review

Verdict: **Not ready — one critical migration defect**

## Critical

`src/service/migrate.ts:226-252` — alleged nested `BEGIN` transactions in v6→v7 migration. Collapse column adds, backfills, index creation, and error normalization into one transaction. Add a dedicated v6→v7 migration test.

## Warnings

- `src/service/backfill.ts:313-314` — tautological `complete = complete && !descendantsChanged`; simplify.
- `src/service/live.ts` — `firstCommitSeen` remains diagnostic only and does not gate readiness; optional cleanup.
- `src/service/api.ts:629-645` — canonical session list loads up to 10,000 rows; monitor, no immediate change required.

## Missing tests

- Dedicated v6→v7 migration test.
- Confirm sourceGeneration fixture updates.
- Panel `document.hidden` stop/resume test.

## Release readiness

Blocked by migration transaction nesting. After fix/test, ready modulo real-host smoke evidence. RB-08 remains accepted-deviation.

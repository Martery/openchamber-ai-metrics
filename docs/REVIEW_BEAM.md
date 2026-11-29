# Beam Free Max Final Review

Verdict: **Request changes**

## Critical

1. **Null activity becomes epoch zero** — `src/service/store.ts:158`, `src/service/store.ts:637`. `Math.max(... ?? 0)` stores 0 when both sides are null; retention can delete never-active sessions. Use null-aware max and test null/timestamp/zero/retention cases.
2. **Missing observation timestamps treated as newer** — `src/service/store.ts:168,170`. Missing cumulative/metadata timestamps can overwrite stored values. Require non-null incoming timestamps before replacement; initial insert may use null; add stale/equal/newer tests.

## Suggestions

- Remove/raise 100-page descendant discovery cap or make it cursor-cycle based.
- Add `verify:artifacts` to `npm run check`.
- HTTP-only loopback matches floor; no change required unless future host exposes HTTPS loopback.

## Missing tests

Null activity remains null; null cumulative/metadata timestamps do not overwrite; equal metadata timestamp is first-wins; retention never deletes null activity.

## Release readiness

Substantially complete, but store-merge defects must be fixed before release. Explicitly pending evidence remains macOS/Linux RB-03, real 2.8 `ctx.session.tokens`, RB-05/06 promotion, commit/push, and RB-09.

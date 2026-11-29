# Consolidated Review Fix — Passes 7–8

- **Date:** 2026-11-28
- **Scope:** Passes 7 and 8 of the consolidated review only. **Passes 9–10 are not implemented** and must not be claimed. No commit, no push.
- **Discipline:** local source/test changes only; no OpenCode session, prompt, tool, config or workspace mutation.

## Pass 7 — Picker, tree revision and hints

- `/v1/sessions` in `src/service/api.ts` now returns **roots plus locally known orphans only**. Ordinary descendants (whose parent is a locally known session) and deleted rows are excluded; a missing parent makes the session an orphan and keeps it reachable in the picker.
- Tree summaries use the **global aggregate revision** rather than the max of member revisions, so any member update invalidates tree-scoped cursors (`aggregateVersion: ctx.store.aggregateVersion('global')`).
- Service hints now resolve a **watched root** before throttling (`Emitter` root resolver wired in `src/service/main.ts` via `collectTree`). Multiple child updates in one second coalesce into one root hint; the existing global `<30/s` and `<256000 chars/s` limits still apply and data is never dropped, only hints. The coalesced hint payload carries the **root/global aggregate revision** (`store.aggregateVersion('global')`), never the child's own version.

**Tests:** `test/unit/review-pass7.test.ts` (3 tests) — root/child/orphan/deleted picker filtering; high global vs low child revision; two child hints coalescing to one root hint with the **full payload** asserted as `{sessionId:'ses_root', aggregateVersion:<global revision>}`. One existing cursor test was extended with a second root so picker pagination still exercises the global revision.

## Pass 8 — Panel comparison, cost labels and selection

- `src/panel/host-tokens.ts` compares the 2.8 host total as **`prompt + output + reasoning`** against the equivalent message-derived sum from `tokenComposition` (`input + cacheRead + cacheWrite + output + reasoning`). The host `prompt` already includes input/cache reads/cache writes, so host cache fields are never added again. Mismatch is suppressed unless **all five message-derived components have complete coverage** and history is complete; `summary.totalTokens` is never used for the comparison.
- Every cost surface now carries the honest label: summary tile reads `Recorded cost · <costLabel>` with the provider-reported/catalog-estimate caveat; step rows read `Recorded cost <amount>`; breakdowns and reconciliation show `Recorded cost — provider-reported or catalog estimate; not invoice truth.`
- `onReady` snapshots in `src/panel/main.ts` only change the selected chat when the **host-selected session actually changes**. A repeated theme/locale snapshot for the same host session no longer overrides a chat chosen from the historical picker. Genuine host-session changes still update the selection.

**Tests:** `test/unit/review-pass8.test.ts` (2 tests) — host `prompt+output+reasoning` vs message-derived components, ignoring host cache fields and the cumulative headline; suppression with partial output/reasoning coverage or incomplete history. `test/panel/stage5-ux.test.ts` (2 added tests) — cost labels across surfaces; same-session theme snapshot preserves user selection while a real host-session change updates it.

## Verification

| Command | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npm test` | PASS — **32 files / 191 tests** (7 new Pass 7–8 tests) |
| `npm run build` | PASS |
| `npm run verify:manifest` | PASS — floor SDK 2.7.3 |
| `npm run smoke:install` | PASS — folder-installable layout |
| `npm run check` | PASS — full sequence |

## Limitations / remaining work

- **Passes 9–10 of the consolidated review are out of scope here and were not started.** No evidence is claimed for them.
- Stage 6 release limitations remain unchanged: RB-03 cross-platform, real 2.8 `ctx.session.tokens`, RB-05/RB-06 promotion, committed artifacts and non-gating RB-09.
- Hint coalescing is verified with a fake callback target; no new real-host callback smoke was run in this pass.

**Stop after Pass 8.**

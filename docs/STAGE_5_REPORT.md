# Stage 5 Report — Full UX

- **Date:** 2026-11-28
- **Scope:** Stage 5 only (PLAN.md items 27–28), including the six architect-correction findings. No Stage 6+ work, no commits, no pushes.
- **Prerequisite check:** Stage 4 remained `PASS`; no Stage 4 behavior was regressed. Service DTO changes are additive and backward-compatible; older cached snapshots are tolerated by the panel.

## Files created / extended

- New panel modules: `src/panel/ui.ts`, `src/panel/steps.ts`, `src/panel/reconciliation.ts`, `src/panel/failures.ts`, `src/panel/settings.ts`, `src/panel/breakdowns.ts`, `src/panel/host-tokens.ts`, `src/panel/glossary.ts`.
- Rewritten/extended: `src/panel/main.ts`, `src/panel/summary.ts`, `src/panel/history.ts`, `src/panel/host.ts`, `src/panel/styles.css`, `src/panel/components.ts`.
- Service/shared: `src/shared/contracts.ts` (token composition, per-step split, tree agent/state, structured failure events, sort-bound cursors), `src/shared/metrics.ts` (per-field cohorts), `src/shared/cursors.ts` (sort in binding), `src/service/api.ts` (latest-event state derivation, structured failure fields).
- New tests: `test/panel/ux.test.ts` (6), `test/panel/stage5-ux.test.ts` (10), `test/unit/stage5-dto.test.ts` (6).
- Verification harness: `spike/ux-harness/server.mjs` (read-only fake-host iframe harness serving the built panel).
- This report: `docs/STAGE_5_REPORT.md`.

## Implemented surface

- **Rail panel and full page:** one component set mounted once; the full-page surface adds the chat/root picker, history coverage, backfill controls, subagent tree, settings/privacy, glossary and a wider four-column tile grid that collapses to two columns at narrow widths. Selecting a session/subagent changes analytics scope only and never mutates an OpenCode chat.
- **Views:** four summary tiles, time composition, aggregate token split with cache hit rate, full per-step token split, steps, agents/models/tools/failures breakdowns with server-side sorting, cost reconciliation, structured retry/failure event rows, settings and glossary. Cursor paging and `overflowCount` drive **Load more** in steps, breakdowns, tree and recent chats.
- **States:** distinct no-session, no-metrics, loading, cached-while-refreshing, partial, offline, permission-required, service-failed, unknown (`—`) and empty-list states, with one bounded Retry action on the error banner.
- **Theme/locale/a11y/responsive:** host tokens only (no hardcoded palette, CSS bars, no chart dependency); `applyHostReady` on every snapshot without remount; host locale formatting; `aria-live` for state only, `role="alert"`, tablist tabs, labeled bars with text values, visible focus, reduced motion, 360 px wrapping/coarse-pointer sizing and no horizontal overflow.

## Six architect findings — corrections and evidence

1. **Cached / offline / error.** `serviceGet`/`servicePost` convert rejected `serviceRequest` calls into bounded `OFFLINE` (`HOST_UNAVAILABLE`/`HOST_TIMEOUT`) or `SERVICE_FAILED` envelopes; upstream text is never surfaced. A failed summary refresh keeps the last good snapshot instead of nulling it; `busy` is cleared in `finally` for every path; the error banner carries exactly one Retry button (hidden for permission errors). Tests: cache retained across OFFLINE/service failures and a rejected transport, busy cleared, Retry restores the clean state (`test/panel/stage5-ux.test.ts`).
2. **Metric / detail surfaces.** `SummaryDTO.tokenComposition` exposes per-field input/output/reasoning/cache-read/cache-write measures plus aggregate cache-hit rate; `StepRowDTO` exposes the full five-field split. Tree rows expose `agent` and `state` (`active`/`failed`/`interrupted`/`idle`) and are selectable buttons. `SummaryDTO.failureEvents` provides structured retry/execution/step/tool rows (time, kind, session, agent/model, attempt, structured error type/status only — no content, paths or raw bodies). Tests: `test/unit/stage5-dto.test.ts` and panel tests for rendered split/failure/tree rows.
3. **Breakdown sorting.** Agents/models sort server-side by `cost|tokens|steps|latency`; `sort` is part of the opaque cursor binding, so a cursor from another sort is rejected. Tools/failures do not bind or request sort and the sort control is hidden for them. Tests assert all four orders, cross-sort cursor rejection and hidden-control behavior.
4. **2.8 cross-check.** The host-selected session ID is tracked separately from the picker. The cumulative label/badge is shown only when `scope=own`, the selected session equals the host session, and the summary is own-scope; it is never compared to tree totals and never added to totals. Tests cover picker changes and tree scope; browser probe confirmed `crossHidden:true` after switching to tree scope.
5. **Async stale protection.** Steps, breakdowns, tree and recent chats have per-view generations; superseded page responses are ignored, and cursors reset on session/scope/tab/sort changes. Tests cover rapid selection, tab/sort changes, stale load-more appends and a late tree response after leaving tree scope.
6. **Actions / responsive.** The empty-state **Load chat metrics** now starts a recent backfill; a successful clear clears cached data and refreshes the visible summary. Full-page rows wrap below 900 px and tiles collapse to two columns below 720 px. Browser checks at 360 px cover the full page with expanded sections and wrapped subagent/step rows.

### Final blocker (fixed)

- **Latest-event tree state:** session state is now derived from the newest execution, step or tool event by timestamp (with a deterministic tie-break), instead of any historical failure/start. `started → succeeded` reports `idle`, and `failed → recovered` (execution or step) reports `idle`; a failure that is genuinely the newest event still reports `failed`.
- **Structured failure fields:** tool rows keep their persisted `errorStatus` (instead of a null placeholder), and execution failure rows carry the session's known recorded model when the execution event itself has no model field. No content, paths or raw error bodies are added.
- **Recovery tests:** `test/unit/stage5-dto.test.ts` adds `started→succeeded`, `failed→recovered` across execution and step events, and tool `errorStatus` / execution model preservation with newest-event ordering.

## Gate evidence

| Command | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npm test` | PASS — **22 files / 126 tests** (16 happy-dom UX tests, 6 Stage 5 DTO/sorting/recovery tests) |
| `npm run build` | PASS — `panel/main.js`, `panel/main.css`, `service/main.js`, `dist/extension` |
| `npm run verify:manifest` | PASS — floor SDK 2.7.3 |
| `npm run smoke:install` | PASS — folder-installable layout |
| `npm run check` | PASS — full sequence |
| `see spike/report.md` | PASS — safe isolated 2.7.3 allowed GET 200 and filtered SSE 200, no deltas, no `session.usage.recorded`, no OpenCode mutation |

### Real browser / host visual check

The paired `browse` extension was offline (`connected:false`, `paired-offline`), so the real-browser check used OpenChamber's browser panel against the read-only iframe harness (`spike/ux-harness/server.mjs`) serving the actual built `dist/extension/panel`.

| Check | Evidence |
|---|---|
| 360 px full page, dark, all sections expanded | Probe: `panelWidth:360`, `full:true`, `themeMode:dark`, `surface:page`, `tilesColumns:"166px 166px"`, `maxScrollY:0`, `crossHidden:true`. Screenshot `.openchamber/screenshots/page-2026-11-28T09-24-04-198.jpg` — token split, structured failure rows, selectable subagent rows with `idle`/`failed` badges, wrapped step rows, no horizontal overflow |
| Desktop full page, light | Probe: `full:true`, `themeMode:light`, `tilesColumns:"350px 350px 350px 350px"`, `maxScrollY:0`; screenshot `.openchamber/screenshots/page-2026-11-28T08-59-31-705.jpg` |
| 360 px rail, dark | Two-column tiles, wrapped labels, stacked actions; screenshot `.openchamber/screenshots/page-2026-11-28T08-57-47-970.jpg` |
| Keyboard focus | `Tab` moved focus to the first control; expanded-section check ended with focus on `SUMMARY:Subagents`; visible focus outline |
| Theme without remount | Happy-dom asserts node identity unchanged across ready snapshots; browser probe shows new theme tokens applied |

A CSS defect found during this pass (author `display:flex` overriding the `hidden` attribute on `.oc-error`/`.oc-crosscheck`) was fixed with a global `[hidden] { display:none !important; }` rule and re-verified visually.

## Limitations / deferred

- **Real 2.8 host cross-check:** the guard/badge are implemented and exercised with synthetic `ctx.session.tokens` data; verification on an actual 2.8 host remains Stage 6 **verification-only** work (PLAN item 29).
- **Coarse-pointer device:** only the `@media (pointer: coarse)` 32 px control rule was verified; no touch device was available in the browser panel.
- **Paired Chrome browser:** the `browse` relay was offline; the OpenChamber browser panel harness was used instead.

## Gate status

- **AC-11 — green.** Panel and full page work at 360 px and desktop; theme switching does not remount or lose selection; loading/empty/partial/stale/offline/permission/failed states are distinct; keyboard focus, labels, non-color status, labeled bars and reduced motion are covered; the panel uses host tokens and matches compact telemetry density.
- **AC-12** remains supported by the Stage 4 floor evidence and the 2.7.3-safe floor smoke; 2.8 cumulative fields remain cross-check-only.
- RB-01, RB-02, RB-04: `pass` (earlier stages). RB-07: `pass` (Stage 4, retained). RB-03 cross-platform and RB-05, RB-06, RB-08: `pending-release`. RB-09: open, non-gating.

**Stage 5 verdict: PASS — stopping at the Stage 5 gate.** No Stage 6 work, no commits, no pushes.

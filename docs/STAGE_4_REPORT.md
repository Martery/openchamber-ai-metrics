# Stage 4 Report — Recovery and Privacy

- **Date:** 2026-11-28
- **Scope:** Stage 4 only (PLAN.md items 24–26). No Stage 5+ work, no commits, no pushes.
- **Prerequisite check:** verified Stage 1–3 files and reports already present; no Stage 1–3 work was duplicated.

## Files created / extended

- New: `test/privacy/canaries.test.ts`, `test/contract/auth-limits.test.ts`, `test/integration/recovery.test.ts`, `test/integration/state-transitions.test.ts`, `docs/STAGE_4_REPORT.md`.
- Extended: `src/service/live.ts` (filter negotiation, fallback subset, dirty queue, watch leases, safety reconciliation, event gaps, reconnect jitter, transport classification, resync hooks), `src/service/emit.ts` (global hint throttling), `src/service/store.ts` (retention from real activity, checkpoint), `src/service/api.ts` (lease renewal, status fields, retention/checkpoint wiring), `src/service/main.ts` (capture-state hooks), `src/service/auth.ts` (defensive body-cap handling), `src/shared/contracts.ts` (status fields).

## Implemented surface

- **Watch leases**: panel requests renew a 10-minute lease per session; a safety timer checks every 30 s and reconciles each active watched session at most once per 60 s; expired leases are dropped.
- **Reconnect / fallback**: SSE full filter is negotiated down to the minimal `FALLBACK_TYPES` subset on 400/403; refusal of both enters **history-only** without ever subscribing to an unfiltered stream. Stream end, inactivity, cumulative cap and transport error mark an event gap, bump the source generation, mark watched sessions `resync required`, reconcile watched/dirty sessions, and reconnect with 1/2/4/8/30 s backoff plus jitter.
- **Bounded queues**: dirty flags coalesce by session, cap at 256, and overflow marks `resync required` rather than dropping data silently.
- **Large-response degradation**: single-message reads fall back to the message-list route on `CAP_EXCEEDED`/413 as well as not-found/unavailable; JSON reads cancel their reader in `finally` on timeout/cap.
- **Restart recovery**: `Backfill.resumeOnStartup()` resumes only recently active jobs; reconnect/resync hooks refresh watched sessions and update `lastResyncAt`.
- **Retention/clear**: retention deletes only rows whose persisted `activity_at` is older than the cutoff (never `Session.Info.time.updated`); clear deletes all metric rows and checkpoints WAL.
- **Privacy**: full canary suite across all subscribed coarse event types — assistant text, reasoning-equivalent fields, tool input/output/metadata, raw error messages, file paths, fake credentials — with assertions against SQLite/WAL, callback/service events and panel DTOs. There is **no dedicated log file or log sink**; child-process stdout/stderr is captured and scanned instead. Source files contain no external destinations; auth is timing-safe and bodies are capped at 64 KiB.
- **Source switching**: generation tokens continue to discard stale whole batches; gaps bump generation.

## Gate evidence

| Command | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npm test` | PASS — **19 files / 104 tests** |
| `npm run build` | PASS |
| `npm run verify:manifest` | PASS — floor SDK 2.7.3 |
| `npm run smoke:install` | PASS — folder-installable layout |
| `npm run check` | PASS — full sequence |
| `see spike/report.md` | PASS — safe isolated 2.7.3 allowed GET (200) and filtered SSE (200), no `session.usage.recorded`, no deltas, no OpenCode mutation |

Privacy evidence: `test/privacy/canaries.test.ts` drives every subscribed event type through `LiveCapture` **and full backfill** into a real temp SQLite DB with fake credentials, then scans DB/WAL files, in-memory dirty/resync queues, the callback hint, captured child stdout/stderr (no dedicated log sink exists) and **all DTO routes** (`status`, `sessions`, `settings`, summary, steps, tree, all four breakdown kinds, real job DTOs, backfill responses, settings writes and clear responses) for **ten unique canaries** — none appear. `test/contract/auth-limits.test.ts` proves exact bearer comparison, bounded body errors (including a real HTTP 413 response) and loopback-only destination validation. `test/integration/recovery.test.ts` proves filter negotiation, history-only fallback, lease/safety/overflow behavior, gap generation bump, bounded resync retry and activity-based retention; `test/integration/state-transitions.test.ts` proves the service visibly transitions live → reconnecting → live after a gap.

The residual-memory review and the final allocation/sampler patch both re-ran the full privacy suite; the latest `npm run check` is **38 files / 214 tests** (including all DTO-equivalence, migration, final-allocation and sampler-isolation tests), with the 117-final duplicate integration asserting exactly 117 reads and 117 rows. **RB-07 remains `pass`**. The §9.2 harness retains 480 privacy-safe response records containing only byte lengths, synthetic session IDs and numeric counts (indexed steps, latest-step count, failure retries, overflow) — no text, paths or transcript is recorded.

### Architect findings (all six addressed)

1. **Reconnect**: gap recovery aborts stale JSON reads, bumps generation, performs generation-checked newest-tail resync for watched/dirty sessions, and clears `resyncRequired` only after a committed batch. Reconnect timers are tracked and cancelled on `stop()`. Tests prove a missed step is recovered and the `reconnecting → catching_up → live` transitions occur.
2. **Tree leases**: scope members are resolved first and the lease is renewed for the selected session plus every in-scope descendant. Tree-lease test added.
3. **Live fallback**: single-message cap/413 restarts the list fallback at 50→10→1 with `cursor.next&limit`; committed messages dedupe; an unreadable single message leaves history partial. Degradation test added.
4. **Retention/clear**: retention bumps per-session and global revisions; clear preserves source identity, clears metric rows, checkpoints WAL and resets in-memory dedupe/dirty/resync/lease state. Post-retention cursor and post-clear live-write tests added.
5. **Privacy**: canaries now run through live ingestion **and full backfill**, including user text, reasoning, attachment/diff and command text. All **ten** canaries are scanned across SQLite/WAL, in-memory dirty/resync queues, callback hints, captured child stdout/stderr and every DTO surface (`status`, `sessions`, `settings`, summary, steps, tree, agents/models/tools/failures, real jobs, backfill/settings/clear responses). The suite was re-run in the final review pass and remains green; **RB-07 stays `pass`**.
6. **Request bodies**: empty/malformed JSON returns bounded 400; oversized returns 413 JSON and stops reading without invoking the handler. Tests added.

### Final blockers (all four addressed)

1. **Reconnect gating**: explicit `streamReady`/`resyncComplete` flags drive `reconnecting → catching_up → live`; tail resync paginates with `cursor.next&limit` until the known indexed boundary is covered, commits user/compaction/retry extras, uses a fresh `AbortController`, and only advances `lastResyncAt`/emits completion after required sessions commit. Missed-step and state-transition tests added.
2. **Clear safety**: clear cancels/retires active backfills and live work, bumps source generation, clears DB and in-memory queues/dedupe/leases, checkpoints, and restarts live only if it was running. Clear-during-fetch and clear-during-backfill tests prove no aborted fetch/job repopulates the cleared DB.
3. **Oversized body**: the server stops reading with `pause()`, writes a bounded 413 JSON body, then drains/destroys the request after the response. A real HTTP-server test asserts status 413 and JSON body.
4. **RB-07 evidence**: ten canaries across all DTO surfaces and in-memory queues; RB-07 promoted to `pass`.

### Final blockers (addressed)

- **State gating**: `main.ts` now allows live → reconnecting → catching_up → live; `LiveCapture` exposes explicit `streamReady`/`resyncComplete` transitions via `emitState()`, with a visible catching_up interval before live. Service-level test proves the transitions via `/v1/status`.
- **Tail resync extras**: extras accumulate across pages (never reinitialized per page), extras-only pages commit, user/compaction activity feeds `activity_at`, retries from already-known steps are processed, and failed resync retries automatically with bounded backoff. Multi-page extras-only and failed-resync retry tests added.
- **Report**: corrected the stale canary paragraph to ten canaries and the actual DTO/queue coverage; RB-07 remains `pass`.

### Final readiness-state blocker (fixed)

`maybeLive()` now requires explicit `LiveCapture.readyForLive` (`streamReady && resyncComplete && running`) in addition to a completed initial resync; a commit alone never moves the service to `live`. `stop()` and `resetAfterClear()` reset both readiness flags. `/v1/status` exposes `streamReady`/`resyncComplete` for verification. A service-level test registers a watch lease, forces a gap whose tail resync keeps failing, allows a successful final-step commit, and asserts the state never returns to `live` while resync is incomplete.

## Gate status

| Gate | Status |
|---|---|
| Stage 4 exit (PLAN §11 items 24–26) | **PASS** — implementation and fake/fixture evidence complete |
| RB-01 / RB-02 / RB-04 | `pass` from earlier stages |
| RB-03 cross-platform | **pending-release** (no new evidence completed) |
| RB-05 Source-switch atomicity | **pending-release** (test evidence exists; status held pending per instruction until formally completed) |
| RB-06 Transport degradation | **pending-release** (classification/integration evidence exists; status held pending) |
| RB-07 Privacy canaries | **PASS** — ten-canary suite across DB/WAL, queues, hints, captured stdout/stderr and every DTO surface (re-run in final review) |
| RB-08 Resource budgets | **pending-release** |

## Known limitations

- Event coverage for retries/failures is still not proven complete; the coverage notice remains.
- No real 20-second wall-clock inactivity or live 8 MB termination was exercised; fake transports and injectable timeouts cover classification and cancellation.
- Real-host smoke remains read-only; no live assistant step or event gap was generated on the floor host because that requires session mutation.
- Resource budgets (RB-08) are not measured here.

## Remaining evidence before Stage 5

1. Keep `npm run check` green and built artifacts present.
2. Preserve lease/watch and history-coverage behavior while adding full UX.
3. Complete and formally close RB-03 cross-platform and RB-05/06/08 with their §9.4 evidence before release; RB-07 is now `pass` and the remaining deferred gates stay `pending-release`.

**Stage 4 verdict: PASS — stopping at the Stage 4 gate.**

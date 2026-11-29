# Stage 6 Report — Hardening and Release Review

- **Date:** 2026-11-28
- **Scope:** Stage 6 only (PLAN.md items 29–31). No commit, no push, no Stage 7 work.
- **Discipline:** no OpenCode session, prompt, tool, permission, workspace or config mutation. Real-host work is either the previously captured isolated 2.7.3 floor smoke or a read-only isolated 2.8 probe.

## Work completed in this stage

1. **Architect performance fix** — `src/service/store.ts` now caches fixed prepared statements (7 fixed + 3 optional extras, independent of rows/pages), issues one page-level `message_id IN (...)` existence query, prepares tool/extras statements only when needed, and skips step rewrites on identical `field_hash`. Both generation checks, `BEGIN IMMEDIATE` page atomicity, ordering and aggregate invalidation are preserved. `src/service/opencode.ts` decodes responses incrementally without a Buffer double-copy; `src/service/schemas.ts` fully normalizes only tool parts. `src/service/backfill.ts` removed the 200-page cap in favor of repeated-cursor/cycle detection and uses an index+Set discovery queue; a repeated cursor now raises structured `CURSOR_CYCLE` (job `failed`, rows preserved, history partial, chain `complete=false`) rather than marking the walk complete, and `seenCursors` is cleared whenever a cap/413 deletes and restarts the chain at a new page size. `getChain()` now exposes `filtersJson` so a resumed walk keeps its head IDs and reaches terminal reconciliation.
2. **§9.2 child-process performance protocol** — `spike/perf-harness.mjs` spawns the built service with a fake loopback upstream, samples OS CPU/RSS counters, drives 60 s idle, a 300 s live workload, three isolated 500-page/2,500-row backfill repetitions, ≥100 cached and ≥100 cold panel reads, ≥100 **event→service-final** observations, and ≥100 **event→panel-DOM-render** observations from a happy-dom observer driving the built panel. The panel child is seeded with populated session metadata/steps before cached reads; cold reads target distinct metadata-known chats. It fails closed on invalid/zero OS counters, records the Node executable/version and built-service hash, counts callback hints globally/per-root/by characters, and records route/session read counters and active backfill duration. Raw samples retained in `docs/PERF_PROFILE.md`, with the prior run preserved as `raw-samples-baseline.json`.
3. **Packaging** — `scripts/verify-artifacts.mjs` checks that built JS/CSS/HTML are mirrored byte-for-byte into `dist/extension` with no TS sources shipped; `npm run verify:manifest` and `npm run smoke:install` remain in `npm run check`.
4. **New required tests** — `test/unit/store-hotpath.test.ts` (bounded statement count, duplicate/within-page/mixed pages, exact indexedCount after restart, zero writes on either generation guard); `test/integration/backfill-500.test.ts` (500 pages/2,500 rows/499 cursor-only continuations, terminal completion, pause/resume/restart, 413 50→10→1, structured `CURSOR_CYCLE` failure with rows preserved and history partial, and 413-after-continuation with repeated cursor values across page-size attempts); `test/perf/budgets.test.ts` (sampler fail-closed rules and hint-rate limits). Existing metric/DTO/privacy tests were not modified.
5. **Documentation** — `README.md` now covers install, isolated-install guidance, trust/privacy notices, retention/clear controls, unsupported VS Code/web hosts, formula glossary, commands and evidence limitations. No `LICENSE` was added because none was authorized.
6. **Optional 2.8 probe** — `spike/report.md` launched the installed 2.8 app in a separate isolated profile and read host version/runtime config through CDP only. It created no session and installed nothing, so `ctx.session.tokens` was not observed; real 2.8 verification stays pending-release.

## Performance evidence (SPEC §9.2)

| Measure | Result | Budget |
|---|---|---|
| Idle CPU / peak RSS | **PASS** — 0% core / 57,528,320 B (54.86 MiB) | <0.2% core / ≤67,108,864 B |
| 5-min live batch CPU / peak RSS | **FAIL (RSS)** — 0.010% core / **69,947,392 B (66.71 MiB, 2,838,528 B over)** | <1% core / ≤67,108,864 B |
| Populated-cached batches CPU / peak RSS | **PASS** — max 58,296,384 B (55.60 MiB) | ≤67,108,864 B every batch |
| Metadata-known cold batches | **PASS** — max 56,946,688 B (54.31 MiB) | ≤67,108,864 B every batch |
| Sustained backfill CPU / peak RSS (3 reps) | **PASS** — 0.058% aggregate; per-rep 0.029% / 0.087% / 0.058%, peak 63,586,304 / 63,324,160 / 63,778,816 B (60.64 / 60.39 / 60.82 MiB) | <10% core / ≤67,108,864 B **every rep** |
| Populated cached latencies (n=240) | **PASS** — p95 2.2388 ms | ≤250 ms |
| Metadata-known cold latencies (n=240) | **PASS** — p95 0.8736 ms | ≤1 s |
| Event→service-final p95 (n=117) | **PASS** — 64 ms | ≤2 s |
| Event→panel-DOM-render p95 (n=117) | **PASS** — 15.07 ms | ≤2 s |

Raw samples: `docs/PERF_PROFILE.md` (single unchanged exact confirmation run), preserved as `docs/PERF_PROFILE.md`; the earlier failed exact run is preserved at `docs/PERF_PROFILE.md`; the prior retained run is `docs/PERF_PROFILE.md`. Protocol summary in `spike/report.md` §8. The run is tagged `release.mode=exact`, `release.exact=true`. It used the **actual Windows host Node 24.22.1** (`...\oc273-sandbox\app\OpenChamber.exe` with `ELECTRON_RUN_AS_NODE=1`); built-service SHA-256 `6233c77dd8384d0f33d4fea1167685dda5bba156edc1c0d3aeef8f09c2a97a2f`. All three isolated backfill repetitions committed 500 pages / 2,500 rows with 499 cursor-only continuations, `orderOnContinuation=0`, job `completed`, `overflowCount=2499` and `historyComplete=true`; active durations 54.6/54.7/55.2 s. CPU/RSS are evaluated **per repetition from each run's own slice** of the shared sample array, with peak = max(start, end, periodic) and completion RSS included. Cumulative RSS at completion was 60.64/60.39/60.82 MiB. The `rssAfterVerificationBytes` values (≈67–70 MiB) are the **tester's own** verification reads after sampling stopped, not part of the workload. The panel observer booted against the built bundle, seeded 5 indexed steps, and produced **117** host-hint → DOM-render observations (p95 15.07 ms). Every RSS figure is from the spawned **service child**; the happy-dom observer runs in the tester/parent process. Each sampling loop owns an immutable PID/phase/bucket/kind/index context; the live sample array contains one PID (2484, 135 samples), so no later panel child enters the live summary. The confirmation run reproduced the failure and exceeded the ceiling by **2,838,528 B** (69,947,392 B vs 67,108,864 B), worse than the earlier 249,856 B failure. This is a real, reproduced finding, not relabeled; per instruction no further rerun or code change was made.

Callback hints were counted: 296 total, maximum 1/s globally and 1/s per root, at most 115 serialized characters/s; the harness enforces **strict** `<30/s` and `<256000 chars/s` limits. Route reads were recorded (1,503 bulk message pages, 117 live message reads), distinct session reads 2, message reads **1,670**. Each cached and cold request consumes its body, asserts HTTP status and retains privacy-safe response bytes, requested-session indexed steps (5 cached / 0 cold), latest-step counts, failure counts and overflow counts (480 records). Sampler validation fails closed on missing/invalid OS counters, PID, `batchKind`, `batchIndex` and phase; samples whose identity does not match their destination context are rejected. Panel batches yield one periodic sample each, so their CPU fractions are `null` and no panel CPU budget is part of the verdict. macOS sampling is explicitly refused.

**RB-08 status: `accepted-deviation` (not pass) — owner acceptance.** Two full uninstrumented exact runs on Node v24.22.1 / hash `6233c77d…` measured live RSS at **67,358,720 B** and **69,947,392 B** above the 67,108,864 B ceiling; all other budgets passed. The owner accepts this overage as a deviation (`docs/RELEASE_DECISION.md`); it is not rewritten as a pass. Diagnostics in `docs/PERF_PROFILE.md` do **not** supersede these results, and no further performance remediation, rerun or service change is authorized. UI latency is genuinely measured, not relabeled; both raw files retain per-batch PID/kind/index, CPU and start/end/peak RSS, DTO counts, response bytes/counts, route counts and DB/WAL/SHM sizes.

## Final verification commands

| Command | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npm test` | PASS — **38 files / 214 tests** (DTO, privacy, migration, final-allocation and sampler-isolation suites) |
| `npm run build` | PASS — panel JS/CSS, service JS, `dist/extension` |
| `npm run verify:manifest` | PASS — floor SDK 2.7.3 parser |
| `npm run smoke:install` | PASS — folder-installable package |
| `npm run verify:artifacts` | PASS — 5 files mirrored byte-for-byte, no TS sources |
| `npm run check` | PASS — full sequence |
| `see spike/report.md` | PASS — safe isolated 2.7.3 GET 200, filtered SSE 200, zero deltas, no `session.usage.recorded`, no OpenCode mutation |
| `node spike/perf-harness.mjs` (host Node 24.22.1, exact mode, 3 reps) | FAIL — §9.2 protocol on live-batch RSS only; raw samples and baseline retained |
| `node spike/report.md` | PARTIAL — read-only 2.8 host version/runtime config; no `ctx.session.tokens` evidence |

## Acceptance criteria (SPEC §19, AC-01…AC-12)

| AC | Status | Evidence / exact limitation |
|---|---|---|
| AC-01 Installation and permissions | PASS on floor / partial on 2.8 | `docs/STAGE_1_REPORT.md` verdict PASS: folder install 201, service status 200, panel frame opened; readiness 1571 ms in `spike/report.md`. 2.8 install not exercised in an isolated profile |
| AC-02 Exact metric formulas | PASS | Golden fixture and unit tests (STAGE_2_REPORT) |
| AC-03 Session/subagent attribution | PASS | Tree/scope tests (STAGE_2/3_REPORT) |
| AC-04 Live behavior without delta overhead | PASS | Filter negotiation, fallback, one-read-per-step and throttle tests (STAGE_1/3/4_REPORT); safe floor SSE 200 with no deltas |
| AC-05 History behavior | PASS | Directional cursor/full canary and backfill/restart tests (STAGE_0/2/4_REPORT) |
| AC-06 Cost honesty | PASS | Reconciliation/cost-source tests and canary suite (STAGE_2/4_REPORT) |
| AC-07 Retry/failure correctness | PASS | Retry dedupe, structured failure-row tests and canary suite (STAGE_3/4/5_REPORT) |
| AC-08 Reconnect and source switching | PASS (fake/fixture) | Reconnect/resync/generation tests (STAGE_4_REPORT); real live-gap on host not generated because it would require session mutation |
| AC-09 Privacy | PASS | Ten-canary suite across DB/WAL/queues/events/every DTO surface, captured child stdout/stderr (no dedicated log sink), two loopback destinations and redirect refusal (STAGE_4_REPORT) |
| AC-10 Performance | **accepted-with-deviation** | Two exact runs on host Node 24.22.1 measured live batch peaks 67,358,720 B and 69,947,392 B (249,856 B / 2,838,528 B over); all other budgets passed. Owner-accepted deviation, not a pass. Model TPS/TTFT targets recorded only (RB-09) |
| AC-11 UX and accessibility | PASS | Happy-dom and real-browser 360 px/desktop checks (STAGE_5_REPORT) |
| AC-12 Host compatibility | PASS on floor / pending on 2.8 and web/server | 2.7.3 floor contract verified; 2.8 cross-check implemented but not host-verified; web/server-hosted OpenChamber unverified/pending-release rather than assumed unsupported; VS Code documented unsupported in README |

## Release gates (PLAN §9.4, RB-01…RB-09)

| Gate | Status | Evidence / exact limitation |
|---|---|---|
| RB-01 Floor host contract | `pass` | S-01/02/03/11 in `spike/report.md` |
| RB-02 OpenCode 2.3.2 read/event/cursor | `pass` | S-04/05/06/07 actual-floor evidence |
| RB-03 Persistence runtime | `pass (Windows)` / **`pending-release` (macOS, Linux)** | S-09 Windows only; no macOS/Linux runner or owner evidence |
| RB-04 Cumulative accounting scope | `pass` | S-08 two-read all-component proof on the real floor; per-session cumulative snapshots |
| RB-05 Source-switch atomicity | **`pending-release`** | Integration evidence exists, but formal promotion was not authorized in earlier stages; held pending per owner instruction |
| RB-06 Transport degradation | **`pending-release`** | S-10 classification + integration evidence exists; real 8 MB/20 s wall-clock and host-cap cases not exercised; held pending |
| RB-07 Privacy canaries | `pass` — no evidence owed | Ten-canary suite, all DTO routes and queues (STAGE_4_REPORT) |
| RB-08 Resource budgets | **`accepted-deviation` (not pass)** | Two exact §9.2 runs on host Node 24.22.1: backfill reps, cold/cached batches, latencies, hints, CPU and counts green; live batch peaks 67,358,720 B and 69,947,392 B exceed 67,108,864 B. Owner-accepted deviation (`docs/RELEASE_DECISION.md`); both raw files and baseline retained |
| RB-09 Model-impact protocol | `n/a-non-gating` (open) | Benchmark protocol not agreed; targets recorded, not a gate |
| Real 2.8 cumulative cross-check | **`pending-release`** | Read-only isolated probe only; no guest session was created, so `ctx.session.tokens` was not observed |

## Remaining evidence before full release

1. macOS and Linux `node:sqlite` host-runtime evidence (RB-03 cross-platform).
2. Real 2.8 host session with `ctx.session.tokens` to verify the labeled cross-check/badge without double counting (AC-01/AC-12).
3. Owner authorization to promote RB-05/RB-06 from their existing integration/classification evidence. Public packaging is included in the clean release commit; deferred evidence remains pending.
4. RB-09 benchmark protocol remains open but non-gating.

## Stage 6 verdict

**ACCEPTED FOR LOCAL USE WITH DOCUMENTED DEVIATIONS — stopping at the Stage 6 gate; not full release validation.** Two full uninstrumented exact runs on Node v24.22.1 / hash `6233c77d…` measured live RSS at **67,358,720 B** and **69,947,392 B** above the 67,108,864 B ceiling; all other budgets passed. The owner accepts the overage: RB-08 is `accepted-deviation` (not pass) and AC-10 is `accepted-with-deviation` (`docs/RELEASE_DECISION.md`). Diagnostics do not supersede those results; no further performance remediation, rerun or service change is authorized. The final allocation/sampler patch is implemented, all **38 test files / 214 tests** pass, `npm run check` (including `verify:artifacts`) is green, the safe floor smoke passes, and both exact runs retained three valid isolated backfill repetitions plus 117 real panel-DOM render observations with PID-isolated raw samples. The UI-latency portion is genuinely measured rather than relabeled. Remaining items are deferred to `TODO.md` / `FUTURE_SPEC.md`.

**Full release validation is not claimed; remaining items are deferred (owner-accepted deviation):**

1. **RB-03 cross-platform:** macOS and Linux `node:sqlite` host-runtime results (no runners or owner evidence available). Windows remains `pass`; the harness explicitly refuses macOS sampling rather than fabricating counters.
2. **Real 2.8 host:** an isolated 2.8 profile with an active guest session to observe `ctx.session.tokens` and verify the cross-check badge (AC-01/AC-12). The read-only probe only confirmed host version/runtime config.
3. **RB-05 / RB-06:** formal owner authorization to promote the existing integration/classification evidence; they remain `pending-release`.
4. **Packaging:** built JS/CSS/HTML artifacts were verified byte-for-byte in `dist/extension` and are included in the sanitized public release commit.
5. **RB-08 accepted deviation (closed by owner decision, not by new evidence):** two full uninstrumented exact runs measured live RSS at 67,358,720 B and 69,947,392 B with all other budgets passing; the owner accepted the deviation. No further performance remediation, service change or rerun is authorized. Raw evidence is retained unchanged and recorded in `docs/RELEASE_DECISION.md`.
6. **RB-09:** benchmark protocol remains open and non-gating.

No macOS/Linux, real-2.8 or committed-artifact evidence is claimed in this report.

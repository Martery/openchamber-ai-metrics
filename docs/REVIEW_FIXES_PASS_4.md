# Consolidated Review Fix — Passes 9–10

- **Date:** 2026-11-28
- **Scope:** Passes 9 and 10 of the consolidated review only. No commit, no push.
- **Discipline:** no OpenCode session, prompt, tool, workspace or config mutation; all host work is isolated/side-by-side or fake-upstream based.

## Pass 9 — Populated performance/panel evidence

- `spike/perf-harness.mjs` now seeds the panel child with **populated session metadata and steps** before cached measurements and measures **240 distinct populated cached reads** and **240 metadata-known cold reads** (individual latencies retained).
- `spike/panel-observer.mjs` boots the **built panel bundle** in happy-dom against the same service, forwards ready/service-request/service-event messages, and measures **host-hint → DOM-render completion** for each live final step. Service-final latency remains a separate series; the two are never relabeled.
- The long 500-page chain is scoped to the isolated backfill session only, so an idle SSE gap cannot resync 2,500 rows and hide the live event steps. Three isolated backfill repetitions retain per-rep CPU/RSS slices, pages/rows/continuations and terminal reconciliation.

**Original Pass-9 host-Node-24 run — superseded by the residual-fix rerun below.** The populated-measurement mechanism (seeded cached reads, real built-panel observer, isolated backfill reps) is unchanged; only the allocation and evidence details were later improved. All superseded figures are removed here and retained only in the archived baseline raw file.

## Pass 10 — Privacy, packaging and docs

- `test/privacy/canaries.test.ts` now scans **every DTO surface**: summary, steps, all four breakdown kinds, tree, real job DTOs, status/sessions/settings, backfill POST responses, settings writes and clear responses, plus DB/WAL, queues, callback hints and child-process stdout/stderr.
- Child stdout/stderr is captured under a canary-bearing upstream 500 failure; no canaries appear. There is **no dedicated log file or log sink** — the test asserts only Node's own warning lines. Reports and README were corrected to stop claiming redacted log files.
- `verify:artifacts` is now part of `npm run check`; docs commands updated. `.gitignore` adds `*.sqlite3`, `*.sqlite3-wal`, `*.sqlite3-shm` and `spike/scratch/` while retaining raw perf evidence.
- README now marks web/server-hosted OpenChamber as **unverified/pending-release** rather than asserting it is unsupported; VS Code remains documented as unsupported.
- Privacy suite was re-run in the final `npm run check` and stays green; RB-07 remains `pass`.

## Verification

| Command | Result |
|---|---|
| `npm run check` | PASS — typecheck, **38 files / 214 tests**, build, manifest, install smoke, `verify:artifacts` |
| `see spike/report.md` | PASS — isolated 2.7.3 GET 200 and filtered SSE 200, zero deltas, no `session.usage.recorded` |
| `node spike/perf-harness.mjs` (host Node 24, 3 reps) | Evidence captured; **FAIL** on live/panel RSS only |
| `npx vitest run test/privacy/canaries.test.ts` | PASS (inside `npm test`) |

## Populated-memory fix plan (A–C)

- **A — Statement reuse:** `CachedStatements` now includes fixed API read statements for steps (all/limited), tools, boundaries, compactions, retries, executions, chain lookup, recent-session variants, known-session IDs and session existence/activity/parent lookups; `sessionSnapshot()` reuses `sessionGet`. Read paths no longer call `db.prepare` dynamically, and the cache is fixed-size with no row/DTO cache. Test: preparation count stabilizes across 240 populated summary reads.
- **B — DTO allocation:** ordinary steps omit an all-null `eventTokens` object; step DTOs are equivalent across pages with cursor-only continuations; completed-read dedupe is a bounded LRU (512); paused SSE frames are capped (256) and overflow invalidates the prefix and requires resync while partial rows remain upgradeable. Tests cover DTO equivalence, pagination, bounded dedupe and frame overflow.
- **C — Harness:** panel samples carry `batchKind`, `batchIndex` and PID; each fresh-child batch records start/end RSS, sample count, peak RSS, DTO counts and DB/WAL/SHM sizes. The verdict now requires **every live/panel batch** and each backfill repetition to stay ≤64 MiB, not just aggregates. The panel observer's unused pending map was removed and listeners/window globals are released on close.

### Superseded residual-fix run

The earlier residual-fix run (SHA-256 `97f900980e5905c02a651165ebb04d85202b0f50d488294e2173fa31b11a659f`) peaked at 68,902,912 B live (65.71 MiB) and is superseded by the final allocation/sampler run below. Its figures are not repeated here; the raw file was retained as `raw-samples-baseline.json` when the final run began.

### First failed exact run after the final allocation/sampler patch

Raw `docs/PERF_PROFILE.md` (byte-identical copy of this failed exact run, preserved before confirmation; the live file was `raw-samples-final.json` at the time); executable `...\oc273-sandbox\app\OpenChamber.exe` with `ELECTRON_RUN_AS_NODE=1`, Node **v24.22.1**, built-service SHA-256 `6233c77dd8384d0f33d4fea1167685dda5bba156edc1c0d3aeef8f09c2a97a2f`. Tagged `release.mode=exact`, `release.exact=true` (not diagnostic).

- Workload kept intact: 60 s idle, 300 s live with 117 final events and 117 panel DOM renders, 240 populated cached reads (24 fresh children × 10, five seeded steps), 240 metadata-known cold reads (4 × 60), three 500-page/2,500-row backfill repetitions (499 cursor-only continuations each, all jobs `completed`, `historyComplete=true`, `overflowCount=2499`).
- Latencies/counts pass: cached p95 2.3741 ms, cold p95 0.8394 ms, service-final p95 64 ms, panel-render p95 15.01 ms (n=117); hints 296, ≤1/s global/root, ≤115 chars/s, enforced against strict `<30/s` and `<256000 chars/s`; 1,503 bulk message pages, 117 live message reads, 1,670 message reads total, `orderOnContinuation=0`. (These are the first-run figures; the confirmation figures are below.)
- **Service-child RSS (1 MiB = 1,048,576 bytes):** idle peak 54,697,984 B = **52.16 MiB** pass; live batch peak 67,358,720 B = **64.24 MiB — OVER** by 249,856 B (0.24 MiB); cached batches ≤58,855,424 B = **56.13 MiB** pass; cold batches ≤54,177,792 B = **51.67 MiB** pass; backfill reps 63,819,776 / 63,901,696 / 63,299,584 B = **60.86 / 60.94 / 60.37 MiB** pass (each including completion RSS). CPU: idle 0%, live 0.031%, backfill 0.185% aggregate (per-rep 0.058% / 0.146% / 0.350%). Panel per-batch CPU is `null` because each short batch yields only one periodic sample with no interval; no panel CPU budget is part of the verdict.
- **Improvement from this patch:** live peak fell from 68,902,912 B to 67,358,720 B (−1,544,192 B ≈ 1.47 MiB); the allocation-only reductions in `summaryRoute` and `stepRows` account for the drop. No workload or threshold was weakened.
- Retained evidence: every sample carries PID/`batchKind`/`batchIndex`/phase; the live sample array contains a single PID (`58896`, 136 samples), so no later panel child can enter the live summary. Each batch/rep records per-batch CPU and start/end/peak RSS; 480 privacy-safe response records hold response bytes, requested-session indexed steps (5 cached / 0 cold), latest-step counts, failure retries and overflow counts; 28 DTO counts, 32 DB/WAL/SHM records (backfill sampled before cleanup).

**First-run verdict:** exact release workload, all latencies, hints, counts, CPU budgets, cold/cached/backfill memory budgets pass; the **live batch peaked at 67,358,720 B, 249,856 B above the 67,108,864 B ceiling**.

### Single unchanged exact confirmation run (final verdict)

Exactly one uninstrumented exact run was executed on host Node 24.22.1 with the **unchanged** built-service SHA-256 `6233c77dd8384d0f33d4fea1167685dda5bba156edc1c0d3aeef8f09c2a97a2f`, no preload/inspector/heap snapshot, no reduced phase, unchanged fixture and all workload constants. Tagged `release.mode=exact`, `release.exact=true`. Raw: `docs/PERF_PROFILE.md`, preserved byte-identically at `docs/PERF_PROFILE.md`.

- Workload unchanged: 60 s idle, 300 s live with 117 finals/renders, 240 populated cached reads, 240 cold reads, three 500-page/2,500-row backfill repetitions (499 cursor-only continuations each, all `completed`, `historyComplete=true`).
- Latencies/counts pass: cached p95 2.2388 ms, cold p95 0.8736 ms, service-final p95 64 ms, panel-render p95 15.07 ms (n=117); hints 295, ≤1/s global/root, ≤115 chars/s; 1,670 message reads, `orderOnContinuation=0`.
- **Service-child RSS:** idle peak 57,528,320 B (54.86 MiB) pass; cached max 58,296,384 B (55.60 MiB) pass; cold max 56,946,688 B (54.31 MiB) pass; backfill 63,586,304 / 63,324,160 / 63,778,816 B (60.64 / 60.39 / 60.82 MiB) pass; **live peak 69,947,392 B (66.71 MiB) — FAIL, 2,838,528 B over** the 67,108,864 B ceiling. CPU: idle 0%, live 0.010%, backfill 0.058% aggregate.
- Live samples carry one PID (2484, 135 samples); 480 response byte/count records, 28 DTO counts and 32 DB/WAL/SHM records retained.

**Final status: owner-accepted deviation — RB-08 `accepted-deviation` (not pass), AC-10 `accepted-with-deviation`.** Two full uninstrumented exact runs on Node v24.22.1 / hash `6233c77d…` measured live RSS at **67,358,720 B** and **69,947,392 B**; all other budgets passed. The owner accepted the overage (`docs/RELEASE_DECISION.md`); the results are not rewritten as a pass. Diagnostics do not supersede them. No further performance remediation, rerun or service change is authorized. Both raw files and the diagnostics are retained. RB-07 is `pass` and owes nothing.

## Residual-memory/performance fix plan (items 1–6)

- **1 — Fake upstream fixture:** `spike/perf-fixture.mjs` now returns **242 roots** (`parentID=null`), only the 24 explicit children for `ses_live`, and `[]` for any unknown parent (including all-root/backfill-only mode). The harness counts root/child/unexpected-child discovery calls; contract tests cover the parentID rules and bounded reads.
- **2 — Sampler:** `spike/perf-sampler.mjs` validates and preserves `pid`, `batchKind` and `batchIndex` on every sample, resets previous CPU state on PID/kind/index/phase change, and computes peak as `max(start, end, periodic)`. Backfill batches include completion RSS; each batch records its own CPU fraction. Tests cover tag survival, PID reset and endpoint peaks.
- **3 — Release evaluator:** `spike/perf-release.mjs` requires exact mode — 240 cached + 240 cold reads, five seeded steps, 60 s idle/300 s live, ≥117 finals and renders, three 500-page repetitions, and full per-batch PID/kind/index tags. Any shortened or diagnostic override can never PASS. Tests reject reduced workloads and missing tags.
- **4 — Service allocation:** `src/service/api.ts` branches by route before loading collections. Summary builds no boundaries/turns/tree-state; `/steps` loads no tools/retries/executions; `/tree` builds only tree state; breakdowns load only the selected kind's data; `historyCoverage` reuses loaded snapshots; `aggregateSteps` receives `allSteps`/groups directly; empty routes take fast paths. DTO-equivalence and spy tests cover populated/empty own/tree and every route.
- **5 — Harness:** every measured GET consumes its body and asserts HTTP status; privacy-safe response bytes and requested-session indexed-steps/latest/failure/overflow counts are retained. The extra unmeasured summary read was removed. The panel observer runs in the tester/parent process while all sampled RSS/CPU is from the spawned **service child** — documented explicitly in the harness.
- **6 — Reports:** byte figures are converted with 1 MiB = 1,048,576 bytes (not 1,000,000); superseded values removed.

`npm run check` PASS: **38 files / 214 tests** (includes DTO, privacy, migration and final-allocation/sampler-isolation suites), build, manifest, install smoke and artifact verification.

## Final allocation/sampler patch

- **Service allocation only:** `summaryRoute` builds `stepByMessage` only when retry rows exist and agent/model maps only for failed/interrupted execution or failed tool rows; with no failure source it returns `failureEvents: []` without maps or sorting. Cost/completed/failed/interrupted counts come from one loop with unchanged predicates. With no tool rows, occupancy is computed in one pass (0 union for steps, exact valid streamed/completed residual predicate, unchanged coverage completeness), avoiding the grouping map and per-step occupancy objects. `stepRows` replaces the event-token temporary array with direct null checks, retaining explicit zero. `completedReads`, SSE buffers, SQLite statements/checkpoints, workload and metric semantics are untouched.
- **Sampler isolation:** each sampling loop owns an immutable context (PID, phase, bucket, `batchKind`, `batchIndex`) with its own previous-state and active flag; samples are built from the context identity and rejected if they do not match the destination bucket. The live summary RSS/CPU is derived from the recorded live batch, not an aggregate that could contain a later panel child.
- **New tests:** 117-step no-tool/no-retry/no-execution DTO equality (aggregates, cost, failures, latest, history, versions), valid/zero/missing/invalid timing, zero-step/partial history, explicit-zero event tokens; sampler PID/kind/index/phase isolation, endpoint peaks and live-summary isolation; a service-level 117-final duplicate integration with exactly 117 reads/rows. Existing nonempty tool/retry/execution/failure, partial-upgrade, in-flight, reconnect and frame-overflow tests remain unchanged and green.

`npm run check` PASS: **38 files / 214 tests**.

## Remaining evidence

1. **RB-08 accepted deviation (closed by owner decision):** two full uninstrumented exact runs measured live RSS at 67,358,720 B and 69,947,392 B with all other budgets passing; accepted as a deviation, not a pass. No further performance remediation, service change or rerun is authorized. Raw evidence is retained unchanged.
2. Deferred external items only: RB-03 cross-platform macOS/Linux, real 2.8 `ctx.session.tokens`, RB-05/RB-06 formal promotion and real degradation evidence, web/server support if desired, RB-09 benchmark, and optional commit/remote publication on explicit instruction. See `TODO.md` and `FUTURE_SPEC.md`.

**Review remediation verdict: owner-accepted deviation — local use with documented deviations, not full release validation.**

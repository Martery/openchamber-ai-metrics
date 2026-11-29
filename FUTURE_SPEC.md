# FUTURE_SPEC — future work strands (not authorized)

This document records possible future strands after the owner's accepted-deviation decision (`docs/RELEASE_DECISION.md`). It defines goals, non-goals and evidence requirements **without authorizing work now**. `TODO.md` tracks the discrete deferred items. Nothing here changes current statuses, source code, raw evidence or the accepted deviation.

## 1. Native/OS baseline attribution (only if the RSS budget is revisited)

- **Goal:** if, and only if, a future owner decision reopens the 64 MiB live RSS budget, attribute the working-set growth to specific native/V8/SQLite sites with sufficient confidence to justify a safe change.
- **Non-goals:** no performance remediation in this strand; no speculative cache/dedupe/SSE/SQLite changes; no treating diagnostic runs as release evidence.
- **Evidence requirements:** uninstrumented exact runs retained alongside any instrumented run; external `WorkingSet64`/`PrivateMemorySize64`/CPU/PID samples; V8 `memoryUsage`, heap statistics and near-peak snapshot; allocation profile by function with no single-site claim generalized to static runtime data; SQLite observations clearly labeled as separate-connection measurements (service uses `synchronous=NORMAL`); native tooling only where privileges allow, otherwise document the exact gap.
- **Existing baseline:** `docs/PERF_PROFILE.md` and the sanitized exact-run summary in `docs/RELEASE_DECISION.md`; machine-specific raw artifacts are omitted from the public repository.

## 2. Cross-platform host validation (RB-03)

- **Goal:** establish `node:sqlite` runtime and WAL/checkpoint behavior on macOS and Linux as already established on Windows.
- **Non-goals:** no Windows re-validation, no fabricated OS counters, no extension of synthetic diagnostics to host compatibility.
- **Evidence requirements:** owner/CI-provided host results with Node version and flags; WAL + `synchronous=NORMAL`, 500-row batches, checkpoint, close/reopen; no native build or silent fallback.

## 3. 2.8 cross-check verification

- **Goal:** verify the optional `ctx.session.tokens` cumulative-field badge on a real 2.8 host without double counting.
- **Non-goals:** no addition of optional fields to totals or subagent rollups; no claim based on the existing read-only probe.
- **Evidence requirements:** isolated 2.8 profile, active guest session, observed optional fields or an explicit absence record, and a captured cross-check badge state.

## 4. Transport degradation evidence (RB-06)

- **Goal:** complement the existing fake 413 / >8 MB / 20 s inactivity / redirect / SSE-cap classification with real wall-clock and host-cap evidence.
- **Non-goals:** no session, prompt, tool or config mutation on a real host; no claim that fake classification alone promotes the gate.
- **Evidence requirements:** recorded error classes, partial/gap state, no forbidden content stored, 20 s measured as inactivity with chunk-reset timer rather than a total request deadline.

## 5. Web/server-hosted OpenChamber support (AC-12)

- **Goal:** only if desired, determine whether web/server-hosted hosts can load the extension and provide the required service contract.
- **Non-goals:** no claim of support or unsupported status without evidence; VS Code remains documented as unsupported.
- **Evidence requirements:** a real host acceptance result or an explicit documented decision not to pursue it.

## 6. Model-impact benchmark (RB-09)

- **Goal:** turn the recorded TPS/TTFT targets into a reproducible benchmark with an agreed noise model.
- **Non-goals:** no treating the current targets as release gates before the protocol is agreed.
- **Evidence requirements:** agreed workload, warmup, sample size and noise model; baseline vs extension measurements; open and non-gating until then.

## 7. Release hardening

- **Goal:** close the remaining deferred validation gates for a future hardened release.
- **Non-goals:** no claim of full release validation while the accepted deviation stands; public publication does not promote deferred evidence.
- **Evidence requirements:** RB-03 cross-platform, real 2.8 cross-check, RB-05/RB-06 formal promotion, AC-12 web decision, and the retained RB-08 accepted-deviation record (`docs/RELEASE_DECISION.md`).

Current accepted status: **local use with documented deviations, not full release validation**.

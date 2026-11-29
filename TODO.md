# TODO — deferred work

All items below are **deferred** by the owner's accepted-deviation decision (`docs/RELEASE_DECISION.md`). They are recorded for future consideration only; none is authorized now. No code, tests, reruns, commit or push are authorized by this file.

- [ ] **RB-03 cross-platform persistence:** obtain `node:sqlite` host-runtime evidence on macOS and Linux (WAL, `synchronous=NORMAL`, 500-row batches, checkpoint, close/reopen). Windows is `pass`; use owner/CI runners or owner-supplied evidence. The harness deliberately refuses macOS OS-counter sampling rather than fabricating counters.
- [ ] **Real 2.8 `ctx.session.tokens` cross-check:** in a separate isolated 2.8 profile with an active guest session, observe the optional cumulative fields and verify the cross-check badge without adding them to totals or subagent rollups. The read-only probe recorded host version/runtime config only; it created no session and observed no `ctx.session.tokens`.
- [ ] **RB-05 formal promotion:** obtain owner authorization to promote the existing source-switch atomicity integration evidence to `pass`.
- [ ] **RB-06 formal promotion and real degradation evidence:** obtain owner authorization to promote the existing transport-classification evidence, and capture real 8 MB / 20 s inactivity / SSE-cap / redirect behavior (the fake classification already exists; real wall-clock cases have not been exercised).
- [ ] **Web/server-hosted OpenChamber support (AC-12):** only if desired; verify or explicitly document behavior. Current status: unverified/pending-release, with no evidence claimed either way. VS Code remains unsupported.
- [ ] **RB-09 model-impact benchmark:** agree a reproducible workload, warmup, sample size and noise model before treating TPS/TTFT targets as gates. Open and non-gating; targets are recorded only.

Explicitly **not** in this TODO: further performance remediation, additional RB-08 live-RSS reruns, or rewriting the two failed exact runs as a pass. The deviation is accepted; those measurements remain retained as-is.

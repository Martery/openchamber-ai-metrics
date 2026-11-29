# OpenChamber AI Metrics

An OpenChamber extension for per-chat AI performance, token, recorded-cost, agent, and subagent metrics. It computes compact measurements from OpenCode messages and coarse events without storing conversation content.

**Status:** public release candidate. The implementation and hermetic test suite are complete. The live-RSS budget overage is an explicitly accepted deviation; external validation items are tracked in `TODO.md` and `FUTURE_SPEC.md`.

## Supported hosts

- **Tested floor:** OpenChamber 2.7.3 with bundled OpenCode 2.3.2 on Windows.
- **OpenChamber 2.8+:** optional `ctx.session.tokens` fields are supported as a labeled cross-check only and are never added to totals.
- **Not supported:** VS Code.
- **Pending validation:** macOS/Linux host runtimes, web/server-hosted OpenChamber, and real 2.8 cross-check observation.

## Install

1. Run `npm ci && npm run build`.
2. In OpenChamber, install `dist/extension` through Settings → Extensions.
3. Grant the requested `service` and `opencode` capabilities.
4. Open the AI Metrics rail panel or full page.

Validate alternate host versions side-by-side with separate user-data and data directories.

## Trust and privacy

> The extension reads OpenCode messages to compute metrics, but persists only numeric measurements and identifiers. The local service can access content while processing it.

- The `opencode` grant can read full message and tool content. The service runs with the OS user's privileges; capability declarations are not a sandbox.
- Persisted data is limited to opaque IDs, timestamps, model/agent identifiers, numeric token/cost fields, tool status/timing, structured error fields, coverage state, settings, and non-secret source fingerprints.
- Conversation text, reasoning, prompts, tool input/output, attachments, paths, command text, diffs, raw events, credentials, and tokens are not persisted.
- The service contacts only the two host-provided loopback destinations and refuses redirects.
- SQLite data is not encrypted at rest. Retention and clear controls are available in Settings.
- `session.usage.recorded` is never requested. Recorded cost is not invoice truth.

## Panel

- Scope: current session or root chat plus subagents.
- History: recent/full backfill with partial-history labels.
- Metrics: TTFT, generated/visible TPS, stream and after-stream time, tool occupancy, token composition, cache hit rate, recorded cost, retries, failures, and model/agent breakdowns.
- States: loading, empty, partial, cached/offline, permission-required, and service-failed.
- Accessibility: keyboard navigation, visible focus, labeled bars, non-color status cues, reduced motion, and 360 px responsive layout.

## Formula glossary

| Term | Meaning |
|---|---|
| TTFT | `firstToken - created` |
| Stream time | `streamed - firstToken` |
| After stream | `completed - streamed` |
| Generated TPS | `(output + reasoning) / valid stream seconds` over a matched cohort |
| Visible TPS | `output / valid stream seconds` over a matched cohort |
| Cache hit rate | `cache read / (input + cache read + cache write)` |
| Recorded cost | OpenCode-recorded USD; provider-reported or catalog estimate, not invoice truth |
| Partial history | Missing pages/sessions are unknown, never zero-filled |

## Development

```bash
npm ci
npm run check
```

`npm run check` runs typecheck, all hermetic tests, build, manifest validation, install smoke, and artifact verification.

The reproducible performance harness is `spike/perf-harness.mjs`. It uses a fake loopback upstream and never mutates OpenCode state.

## Evidence and accepted deviation

Reports are in `spike/report.md` and `docs/STAGE_1_REPORT.md` through `docs/STAGE_6_REPORT.md`.

Two full exact performance runs measured live RSS above 64 MiB: 67,358,720 B and 69,947,392 B. All other measured budgets passed. The owner accepted this as a documented deviation:

- RB-08: `accepted-deviation`
- AC-10: `accepted-with-deviation`
- RB-07: `pass`

Raw machine-specific diagnostics are omitted from the public repository. Summary values and methodology remain in the reports.

## License

No license has been granted. All rights are reserved by the owner.

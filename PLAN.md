# Implementation Plan — OpenChamber AI Metrics

- **Plan version:** 1.2 (final architect corrections; NO-GO for Stage 1 until the Stage 0 gate is green)
- **Date:** 2026-11-27
- **Owner:** single implementation worker (this workspace)
- **Inputs (read in full):** `SPEC.md` (v1.0), `ARCHITECTURE_REVIEW.md`
- **Scope:** MVP only. This phase writes **PLAN.md only** — no implementation code, commits, or pushes.
- **Gating:** RB-01 … RB-08 are release blockers; RB-09 is non-gating. Stage 0 gates *production work* only on floor-contract experiments; RB-05, RB-07, and RB-08 remain `pending-release` regardless of spike results. No API is assumed until verified by Stage 0.

---

## 0. Current workspace state (observed, not assumed)

| Item | Observed value | Consequence |
|---|---|---|
| Git | Branch `main`, **no commits**; `.gitignore`, `README.md`, `SPEC.md`, `ARCHITECTURE_REVIEW.md` untracked | No history to preserve; nothing committed in this phase. |
| Shell Node | `v22.23.5` | Spike scripts run locally. SPEC A-05 cites Node 24.14+ as the host requirement — **verify the actual host runtime separately (S-09)**; the shell result is not host proof. |
| npm | `10.9.9` | Use npm + committed `package-lock.json`. No global `pnpm`/`tsc` → all tooling is local `devDependencies`. |
| `node:sqlite` (shell) | Loads (`DatabaseSync`, `StatementSync`, `constants`, `backup`), emits `ExperimentalWarning`; WAL create/insert/`wal_checkpoint(TRUNCATE)`/close succeed | Feasibility signal only. RB-03 requires the actual host runtime on Windows/macOS/Linux. |
| Installed OpenChamber | **2.8.0.0** at `%LOCALAPPDATA%\Programs\@openchamberelectron` (bundled `opencode-server`) | 2.8 compatibility target only; cannot substitute for the floor. |
| **Floor installer (provided)** | `<floor-installer>` | Use for Stage 0 **only in isolated / side-by-side mode** (separate install dir and separate user-data dir). **Never** let it clobber the 2.8 install. Record exact app + bundled OpenCode versions in `spike/report.md`. |

### 0.1 Roles, prerequisites, and run cadence

| Role | Responsibilities |
|---|---|
| **Worker** (this agent) | Runs one stage per worker run; performs only Stage 0 experiments that are **non-mutating toward OpenCode/host state** (isolated spike packages, fixtures, lockfiles, and temp SQLite DBs are permitted); writes code/tests/docs for the current stage; stops **at every gate** and reports status. Never mutates OpenCode sessions, prompts, tools, permissions, config, or workspace/project files. |
| **Owner** (user) | Supplies the 2.7.3 + OpenCode 2.3.2 Windows artifact, **sanitized real floor captures** for cursor/message-shape/cumulative-scope evidence, fake 2.3.2 streams for volume, the exact floor-compatible SDK version/artifact, **release-only macOS/Linux host-runtime evidence or runners**, and decisions on any STOP/revise item. Approves commits/pushes explicitly. |
| **CI** | Runs `npm run check` (typecheck, tests, build, manifest verification, install smoke) on every change; archives `spike/report.md` and raw measurement samples as release evidence. |

**Prerequisites before Stage 0 can complete:** (a) actual 2.7.3 + OpenCode 2.3.2 Windows artifact (path above); (b) owner-provided **sanitized real floor captures** for cursor behavior (S-05), message/event shape (S-07), and cumulative scope (S-08), plus fake 2.3.2 streams for volume/event generation and an **isolated floor host** for safe allowed-GET and filtered-stream acceptance smoke tests (S-04, S-06); (c) exact pinned floor SDK version. **macOS/Linux runners or owner-supplied host-runtime evidence for S-09 are release-only (Stage 6) prerequisites, not Stage 0 prerequisites.** If any Stage 0 prerequisite is unavailable, mark the affected evidence `pending` and STOP — request owner help rather than substituting fake-only evidence for floor compatibility or mutating a live host.

**Cadence:** one stage per worker run. A worker run ends at the stage's gate with a status report (`pass` / `fail` / `pending-release`, see §2.3) and no work on the next stage until the gate is cleared.

---

## 1. Guiding constraints (from the reviewed spec)

1. No OpenCode plugin, prompt/tool/model-hook interception, delta subscriptions, writes, or prompts to OpenCode. **Stage 0 is non-mutating toward OpenCode and host/workspace state; isolated spike artifacts are permitted** (§2.1).
2. Exactly two network destinations: `OPENCHAMBER_OPENCODE_URL` (reads) and `OPENCHAMBER_HOST_CALLBACK_URL` (`createServiceHost(...).emit` only); both loopback-validated, redirect-refused, timeout-bounded. No third destination (including Console).
3. Every inbound route requires `Authorization: Bearer <OPENCHAMBER_SERVICE_TOKEN>`, including `/health`; comparison is **timing-safe**; inbound bodies have a small explicit byte cap.
4. `/health` answers 200 within **15 s** only *after* env/auth/SQLite validation and storage init succeed, and **before** any upstream read or SSE; before that it returns 503 `LOCAL_FAILURE`. Local readiness and capture state are separate.
5. Persist only allowlisted compact fields; never text, reasoning, tool content/metadata, paths, command text, raw events/errors, credentials, or titles.
6. `session.usage.recorded` is never requested or used. Title/generate attribution unavailable. **Console request-log scraping / Console reconciliation is out of MVP** (SPEC §18 is future-only documentation).
7. Directional pagination is exact; cursors are never combined with `order`; cursor + producing filters are persisted together.
8. Every source resolution/backfill/reconnect/live batch captures a generation token and is discarded **whole** if it changed before commit or emit.
9. `null` → `—`, never `0`; every aggregate carries `Coverage { known, total, complete }` and an invalid-rate count where applicable.
10. Ship built `panel/main.js`, `panel/main.css`, and `service/main.js`; no host-side install/compile; no post-install native build.

---

## 2. Stage 0 — Contract spike (mandatory; gates production work)

**Goal:** convert SPEC §22 assumptions A-01…A-11 and Q-01…Q-07 into observations or STOP decisions. **Only the floor-contract experiments (S-01…S-08, S-09-Windows, S-11) gate the start of Stage 1.** Deferred experiments produce `pending-release` evidence, not early passes. Output: `spike/report.md` with a status matrix keyed to RB-01…RB-09 and the exact commands/versions used.

### 2.1 Read-only discipline and setup

**Hard rules for Stage 0 — what "non-mutating" means:**
- **Prohibited:** creating, modifying, or deleting OpenCode sessions, prompts, tool calls, permissions, or configuration; changing workspace/project files or live host state.
- **Permitted:** isolated probe installs and spike packages (side-by-side 2.7.3 with a separate user-data dir), sanitized fixtures, `package.json`/`package-lock.json`, and temporary SQLite DBs under spike/temp scratch dirs.
- **Real isolated floor host experiments:** S-01, S-02, S-03, S-04, S-06, S-09, and S-11 establish floor compatibility — manifest/env/readiness, **safe allowed-GET acceptance smoke tests**, **filtered-stream acceptance smoke tests**, `node:sqlite` runtime, and callback emit. **Fake-only evidence cannot pass floor compatibility.**
- **Fake or read-only datasets** are for **volume and event generation only** (S-05 pages, S-06 event volume/fallback, S-10 transport classes). **Real sanitized floor captures are required** for cursor behavior (S-05), message/event shape (S-07), and cumulative-scope classification (S-08). If they are unavailable, mark evidence `pending` and STOP.
- S-04 verifies declarations and the adapter allowlist and **never sends requests to forbidden routes on any host**.
- The 2.7.3 installer runs side-by-side; the 2.8 install is left intact.

```powershell
# hand-author package.json FIRST with exact pins (no ^, ~, latest, npm init -y)
# then:
npm install                          # writes package-lock.json
node spike/probe-runtime.mjs         # version/capability/env-presence probe only
```

`spike/probe-runtime.mjs` uses `import { DatabaseSync } from 'node:sqlite'` (or `createRequire(import.meta.url)('node:sqlite')` for CJS) inside try/catch, and prints only: process.version, platform/arch, module availability, and **presence/absence (never values)** of the five env vars. No URL, token, or path is printed.

**Exact-version policy (W6) — two phases to avoid circular pinning:**

1. **Phase 1 (before first install):** hand-author `package.json` with literal exact versions (no `^`, `~`, `latest`) for spike tooling — `typescript`, `esbuild`, `vitest`, `happy-dom` — and for the **exact floor-compatible `@openchamber/sdk` artifact/version supplied by the owner (mandatory)**. `@types/node` is pinned only temporarily to the shell runtime version so the first install can run. Then `npm install` → `package-lock.json`.
2. **Phase 2 (after S-02 and S-09):** once the **actual host Node version** is known, **update `@types/node` to that exact version, reinstall, and record the evidence in `spike/report.md`**. No typecheck or build runs here: `tsconfig.json`, `scripts/build.mjs`, and `src/` do not exist yet — the first `npm run typecheck` and `npm run build` are deferred to Stage 1. `service/main.js --target` is derived from S-02/S-09, never the shell.

All pins and both install passes are recorded in `spike/report.md`; `@openchamber/sdk` remains an exact floor pin throughout.

### 2.2 Spike experiments (in order)

| # | Experiment (non-mutating; real floor host vs fake noted) | What to record | RB / status effect |
|---|---|---|---|
| S-01 | **Manifest acceptance on isolated 2.7.3**: folder-install a probe package matching SPEC **§7.2** (`apiVersion:1`, `engines.openchamber:">=2.7.3"`, `panel.entry/mobile`, `page:true`, `service.entry/runtime/provides/keepRunning`); test fields individually if the combination fails. | Accepted/rejected fields, approval prompts, error text; confirm no `capabilities`/`sessionEvents`/plugin/socket/external-origin needed. | RB-01 → `pass` or `fail`+STOP |
| S-02 | **Service env + load path**: start probe service; record which of `OPENCHAMBER_SERVICE_PORT`, `_TOKEN`, `_DATA_DIR`, `_OPENCODE_URL`, `_HOST_CALLBACK_URL` are supplied (presence only); test CJS vs ESM load; derive service target. | Env names, loader contract, bind requirements, host Node version. | RB-01; feeds W6 |
| S-03 | **15 s readiness**: bind the loopback server first, then demonstrate authenticated **503 before storage init** (controlled init delay) and 200 `{ok:true,version}` within 15 s after it; zero upstream requests and zero SSE before readiness; unauthenticated → 401. | Bind/ready ms, health request log with statuses, upstream/SSE count = 0 before ready, timing-safe bearer. | RB-01 → `pass` or `fail`+STOP |
| S-04 | **Allowed-read contract**: inspect declarations/adapter allowlist; static/contract test proves no forbidden path is ever constructed; **safe allowed-GET acceptance smoke test on the isolated 2.7.3 host** (GET-only). Mocked 2.3.2 server covers negative/path assertions. **No forbidden-route probing.** | Declared paths, query params, response shapes, optional availability, real-host acceptance; zero requests to forbidden routes. | RB-02; REAL HOST + mock |
| S-05 | **Directional pagination (floor-corrected)**: real >100-message session; descending `order=desc&limit=N` then `cursor.next&limit=N` (no `order`) for ≥3 pages with strictly older IDs, zero overlap and terminal cursor; ascending `order=asc&limit=N` then `cursor.next&limit=N` for ≥3 pages with strictly newer IDs; `cursor.previous` reverse-only; cursor+order 400 in all variants; cursor-alone control page size (non-sticky limit); root and descendant session lists ≥2 pages with `parentID` preserved; unified omit-`type` or independent single-value chains; persisted cursor+filters restart continuation; absent/empty/repeated cursor protection. | Cursor field names, order/direction/limit/filters/cursor chain, page sizes, overlap, status codes, terminal behavior; label real vs fake. | RB-02; REAL CAPTURES required; S-05 may not pass before S-06 is complete |
| S-06 | **Filtered SSE**: real HTTP 200 acceptance on the isolated floor host with SPEC §9.3 coarse types. **Fake 2.3.2 stream must additionally prove**: full-filter rejection → fallback-subset negotiation, delivery of required types (final-step, execution, retry, archive/unarchive, compaction, usage, status), `server.connected` as an expected marker and not a requested type, and history-only behavior when all filtered streams are refused (never subscribe to an unfiltered stream). No `session.usage.recorded` or delta types. S-05 may not be marked `pass` until S-06 is complete. | Accepted types, rejection status, fallback status, required-type delivery, marker classification, history-only assertion. | RB-02; REAL HOST acceptance + FAKE negotiation |
| S-07 | **Message/event shape checks** on **real sanitized floor captures**: `Model.Ref {id,providerID,variant?}` (no `modelID`); `agent`, `cost`, `tokens`, `time{created,firstToken,streamed,completed}`, tool `time{created,ran,completed}`; **`tokens.input` excludes cache**; **missing cost vs explicit 0**; compaction shape; event/message IDs; provenance indication. | Field paths and semantics; update fixtures if reality differs. | RB-02, W4; REAL CAPTURES required |
| S-08 | **Cumulative accounting scope** on **real sanitized floor captures**: cite only a parent/child pair whose **own re-fetch** proves the claim; re-fetch the exact pair **twice** to exclude timing drift and record **all token components** (input, output, reasoning, cache.read, cache.write) and cost. Classify as per-session / subtree-inclusive / unavailable / ambiguous; only per-session passes RB-04, otherwise RB-04 stays failed. Check consistency after `session.usage.updated`. | Two-read token components, pair IDs, classification. | RB-04 → `pass` or `fail`; REAL CAPTURES required |
| S-09 | **`node:sqlite` in host runtime (real isolated 2.7.3 host)**: open DB under `_DATA_DIR`, migrate, WAL + `synchronous=NORMAL`, 500-row batch upsert, checkpoint, close, reopen. macOS/Linux repeats are **release-only (Stage 6)** owner/CI evidence. | Host Node version, flags/warnings, timings; fallback decision. | RB-03 `pass (Windows)` / `pending-release (mac, linux)` |
| S-10 | **Transport failure classes** against fake streams/proxy: upstream 413, >8,000,000-byte transfer, **20 s upstream inactivity (timer resets on every incoming chunk — not a total request deadline)**, redirect, SSE cap end. Distinguish each; record page-size 50→10→1 behavior. | Classifiers, partial/gap state; **no OpenCode mutation**. | RB-06 evidence only → `pending-release`; fake |
| S-11 | **Callback emit**: use **exact floor SDK `createServiceHost({ env }).emit('metrics.updated', {sessionId, aggregateVersion})`** (not raw `fetch`); verify loopback URL, timeout, redirect refusal, payload limits, host-side delivery result, and `host.onServiceEvent` delivery in an open spike panel frame; **no third destination**. | SDK emit result, panel event capture, destination assertions. | RB-01; W5 |
| S-12 | **Privacy dry run** with synthetic canaries through a throwaway extractor into a temp DB (no host data). | Confirms allowlist extraction is implementable. | RB-07 evidence only → remains `pending-release` |

### 2.3 Status vocabulary, gate rule, and deliverables

**Status values (used in §2.3, §9.4, §11):**
- `pass` — evidence recorded in `spike/report.md` and/or §9.4 results.
- `fail` — floor contradiction observed → STOP, revise SPEC, request owner decision.
- `pending-release` — not yet evidenced; may be worked on, **must become `pass` at release**; never written as `pass` early.
- `n/a-non-gating` — RB-09 only.

**Stage 0 → Stage 1 gate:** S-01, S-02, S-03, S-04, S-05, S-06, S-07, S-08, S-09-Windows, and S-11 must be `pass` (or an owner-approved reduced behavior with documented scope loss); no `fail` among them. **RB-01, RB-02 (actual-floor read/event/cursor), and RB-04 (per-session cumulative) are all hard blockers for Stage 1; there is no reduced Stage 1 scope that bypasses RB-02 or RB-04.** Fake-only evidence cannot establish floor compatibility — S-04/S-06 require isolated-floor-host smoke tests and S-05/S-07/S-08 require real sanitized floor captures. Statuses **at the end of Stage 0**:

| RB | Status after Stage 0 | Note |
|---|---|---|
| RB-01 | `pass` (if S-01/02/03/11 green) | floor contract |
| RB-02 | `pass` only with actual-floor S-04/S-06 smoke + real S-05/S-07 captures | blocks Stage 1; any downgrade needs owner approval |
| RB-03 | `pass (Windows)` / `pending-release (macOS, Linux)` | cross-platform evidence required at release |
| RB-04 | `pass` only if S-08 = per-session; else `fail` + STOP | revision required otherwise |
| RB-05 | `pending-release` | needs implementation + §9.4 integration evidence |
| RB-06 | `pending-release` | S-10 classification recorded; needs integration evidence |
| RB-07 | `pending-release` | S-12 is preparatory only; needs §9.3 suite |
| RB-08 | `pending-release` | needs §9.2 measurements |
| RB-09 | `n/a-non-gating` | may remain open |

**Deliverables:** `spike/report.md` (status matrix with evidence source labeled real-host / real-capture / fake, observed values, STOP/revise decisions, exact pins from both install phases, isolated-install record); `spike/fixtures/` (sanitized real floor captures); SPEC edits **only** on a floor failure; decision record for module formats (default CJS service / IIFE panel), SDK validator and smoke commands, minimal fallback event subset, and the `server.connected` marker classification.

---

## 3. Stage sequence and vertical slice order

Work proceeds only after the Stage 0 gate. Each stage is one worker run ending at its gate.

| Stage | Deliverable | Exit condition | RB status effect |
|---|---|---|---|
| **1 — Vertical thin slice** | Skeleton → early-bound server → storage/migrations gating `/health` → allowlisted session read → minimal `metrics.ts` with one-step golden test → minimal `live.ts` (filtered SSE, generation tagging, deduplicated final-message read) → compact persistence → summary API → minimal panel. | Real isolated 2.7.3 host shows one live step for open chat; `/health` <15 s; one logical final-message retrieval per step; one-step golden green. | RB-01/02/04 must already be `pass` from Stage 0 and RB-03-Windows `pass`; no deferred gate promoted. |
| **2 — History + tree + scopes** | Backfill chains, root/descendant discovery, `own`/`tree` scopes, selected-child scope, source anchors/generations, archive/delete policy. | Partial-first display; whole-batch discard test; tree counted once. | RB-05 integration test written but gate stays `pending-release` until Stage 4 evidence. |
| **3 — Metrics completeness** | Full accounting separation, matched cohorts, cache/tool timing, retries/failures, coverage. | AC-02/03/06/07 golden + unit green. | RB-04 confirmed from Stage 0; no status inflation. |
| **4 — Recovery + privacy** | Reconnect/resync, 8 MB/20 s classes, watch leases, throttling, canary suite. | AC-04/05/08/09 green. | RB-05, RB-06, RB-07 → `pass` **with §9.4 evidence**. |
| **5 — Full UX** | All sections, paged overflow, settings, a11y/responsive/theme, **2.8 `ctx.session.tokens` type guard + labeled cross-check with mismatch badge**. | AC-11 green at 360 px/desktop and in real browser/host. | — |
| **6 — Hardening** | **Verification-only** 2.8 cross-check on a 2.8 host, perf suite, cross-platform, packaging. | RB-08 → `pass` with §9.2 evidence; RB-09 open non-gating. | RB-03 cross-platform → `pass`. |

---

## 4. Repository/file structure, tooling, dependencies, commands

### 4.1 Proposed structure

```text
package.json                  # manifest (openchamber field) + exact-pinned devDeps + scripts; committed
package-lock.json             # committed
tsconfig.json
vitest.config.ts
README.md  SPEC.md  ARCHITECTURE_REVIEW.md  PLAN.md
.gitignore                    # see committed-artifact policy §4.4

spike/
  probe-runtime.mjs
  report.md                   # status matrix + evidence, committed
  fixtures/                   # sanitized read-only captures
scripts/
  build.mjs                   # esbuild both JS bundles + CSS + assemble install folder
  verify-manifest.mjs         # SDK validator wrapper (command from S-01)
  smoke-install.mjs           # folder-install smoke (steps from S-01)
  check.mjs                   # typecheck + tests + build + verify:manifest + smoke:install

src/
  shared/
    contracts.ts              # DTOs/envelopes/validators; success envelope {ok:true,data,...}
    coverage.ts               # Coverage/Measure, invalid-rate count
    metrics.ts                # minimal in Stage 1 (one-step golden), expanded in Stage 3
    tools.ts  turns.ts  tree.ts  retries.ts  cost.ts  ids.ts  format.ts
  service/
    main.ts                   # bootstrap; early bind, /health gated on storage init; SIGTERM
    env.ts                    # env validation, loopback guards, redirect refusal
    auth.ts                   # timing-safe bearer, inbound body cap
    opencode.ts               # allowlisted GET adapter + global semaphore(2)
    schemas.ts                # 2.3.2 normalizers (Model.Ref, messages, events)
    source.ts                 # fixed anchors, sorted project IDs, generation, namespace
    store.ts                  # SQLite, WAL + synchronous=NORMAL, batch upserts, merge rules
    migrate.ts                # schema DDL + user_version migrations
    ingest.ts                 # allowlist extraction, deterministic IDs, dedupe
    live.ts                   # minimal filtered SSE + generation tags + dedup final reads in Stage 1
    backfill.ts               # jobs, cursor chains, recent/full modes, pause/resume
    reconcile.ts              # debounced Session.Info refresh (incl. execution completion)
    api.ts                    # routes, envelopes, errors, cursors, caps
    emit.ts                   # per-scope aggregate versions, throttled hints
    settings.ts  retention.ts
  panel/
    main.ts  host.ts  summary.ts  steps.ts  breakdowns.ts  tree.ts  tools.ts  failures.ts  settings.ts
    components.ts  format.ts
    styles.css                # theme-token CSS imported by panel/main.ts

panel/index.html              # links ./main.js and ./main.css; committed
panel/main.js                 # built IIFE; committed
panel/main.css                # built CSS; committed
service/main.js               # built CJS; committed

test/
  fixtures/                   # golden step, percentile, tree, snapshot, event, canary
  unit/  contract/  integration/  panel/  privacy/  perf/
```

### 4.2 `package.json` decisions

- Manifest in `package.json.openchamber` per SPEC **§7.2** (not §7.3); exact shape, no extra capabilities.
- **No runtime `dependencies`**; SDK UI kit bundled at build time; `node:sqlite` built-in.
- Two-phase exact pins (§2.1): spike tooling + exact floor SDK pinned before the first install; `@types/node` repinned to the host Node version after S-02/S-09 and reinstalled; service `--target` likewise derived from S-02/S-09.
- Module format: source ESM TS → `service/main.js` **CJS** (no top-level await), `panel/main.js` **IIFE**; no `"type":"module"` unless S-02 proves otherwise.

### 4.3 Exact commands

```powershell
npm install                                   # exact pins + package-lock.json
npm run typecheck                             # tsc --noEmit -p tsconfig.json
npm test                                      # vitest run
npm run test:unit                             # vitest run test/unit
npm run test:contract                         # vitest run test/contract
npm run test:integration                      # vitest run test/integration
npm run test:panel                            # vitest run test/panel
npm run test:privacy                          # vitest run test/privacy
npm run test:perf                             # vitest run test/perf
npm run build
npm run verify:manifest                       # command filled from S-01
npm run smoke:install                         # folder-install steps from S-01
npm run check                                 # typecheck + all tests + build + verify:manifest + smoke:install
node spike/probe-runtime.mjs
```

`scripts/build.mjs` (deterministic, offline):

```text
esbuild src/panel/main.ts   --bundle --format=iife  --target=es2022 --minify --outfile=panel/main.js
esbuild src/service/main.ts --bundle --platform=node --format=cjs --target=<from S-02/S-09> --outfile=service/main.js
copy src/panel/styles.css   -> panel/main.css
copy panel/index.html, panel/main.js, panel/main.css -> dist/extension/panel/
copy service/main.js        -> dist/extension/service/
copy package.json           -> dist/extension/package.json   (root)
```

`panel/index.html` links both `./main.js` and `./main.css`; `src/panel/main.ts` imports `./styles.css` so the bundler always emits it. **Panel tests use per-file `// @vitest-environment happy-dom` directives** rather than a global glob; all other tests use node. Hermetic tests only (fake timers, temp DB, mocked `fetch`); **isolated real-floor-host smoke evidence (manifest, env/readiness, safe GET and filtered-stream acceptance, `node:sqlite`, callback emit) is gathered in Stage 0**, while **cross-platform and full release real-host evidence is Stage 6**. Neither belongs to `npm test`; typecheck/build commands in §4.3 first run in Stage 1 once configs and `src/` exist.

### 4.4 Build artifact policy

Committed: `panel/index.html`, `panel/main.js`, **`panel/main.css`**, `service/main.js`, `package.json`, `package-lock.json`. Ignored: `node_modules/`, `dist/`, `coverage/`, `*.log`, `*.sqlite3`, `*.sqlite3-wal`, `*.sqlite3-shm`, `spike/scratch/`, `.env*`. `.gitignore` is defined here (no dangling §4.5 reference).

---

## 5. Data model, migrations, and persistence

### 5.1 Storage choice

SQLite via `node:sqlite` (`DatabaseSync`) at `OPENCHAMBER_SERVICE_DATA_DIR/metrics.sqlite3`; `journal_mode=WAL`, **`synchronous=NORMAL`** (documented tradeoff: a power loss may lose the last committed transactions, not the store; acceptable for rebuildable metrics), `busy_timeout` set, idle `wal_checkpoint(TRUNCATE)`, no per-event fsync. If S-09 shows `node:sqlite` unavailable: **STOP and re-plan** unless a bundled SQLite-compatible fallback preserves all semantics (WAL, cursors, upserts, atomic batches) **and** RB-08 budgets — no silent native compile and no data deletion.

### 5.2 Schema (v1, `PRAGMA user_version = 1`)

All keys include `source_id`. Timestamps INTEGER epoch ms; nullable token/cost fields (`NULL` unknown, `0` known zero).

| Table | Key columns (compact only) | Notes |
|---|---|---|
| `sources` | `source_id PK`, `fingerprint`, `anchor_session_ids` (JSON, **fixed set, oldest stable**), `project_ids` (**sorted**), `first_seen_at`, `last_seen_at`, `generation` | Fingerprint from **stable IDs only**. Fixed anchors + sorted projects persisted on first resolution and reused on restart; **deleted anchors ⇒ ambiguous** → separate namespace + "Source changed; historical data kept separate". Generation persisted and initialized **above** the stored value. |
| `sessions` | `source_id, session_id PK`, `parent_id`, `project_id`, `created_at`, `activity_at`, `archived`, `deleted`, `history_state`, `indexed_count`, `oldest_indexed_at`, `newest_indexed_at`, `live_capture_start`, `cum_*`, `cum_observed_at`, **`metadata_observed_at`**, `field_hash` | **Custom merge on upsert:** `deleted` monotonic OR; `activity_at` = MAX; indexed counts union; `oldest_indexed_at` MIN / `newest_indexed_at` MAX. **Archive/parent semantics:** `archived` and `parent_id` are taken from the observation with the greatest `metadata_observed_at`; on **equal** timestamps keep the stored value (deterministic first-wins); older observations are ignored. Cumulative fields replace **only when incoming `cum_observed_at >= stored`**. Hash includes both observed-at values (or metadata/cumulative updated by their own guarded statements). Index `(source_id,parent_id)`, `(source_id,activity_at)`. |
| `turns` | `source_id, session_id, turn_id PK`, `user_message_id`, `started_at`, `end_message_id`, `ended_at`, `outcome`, `partial`, `field_hash` | `turn_id` **deterministic** from session + user-message ID (or stable synthetic key); conditional update on `field_hash`, never duplicate on re-index. |
| `steps` | `source_id, session_id, message_id PK`, `turn_id`, `C/F/S/E`, `agent_id`, `provider_id`, `model_id`, `model_variant`, token fields, `cost_usd`, `cost_source='assistant_message'`, `cost_kind`, `finish`, `error_type`, `error_status`, `retry_attempt`, `retry_at`, `field_hash` | Agent/model from the message. Indexes `(source_id,session_id,created_at)`, `(source_id,agent_id)`, `(source_id,provider_id,model_id)`. |
| `compaction_usage` | `source_id, session_id, message_id PK`, `observed_at`, token fields, `cost_usd`, `cost_source='compaction_message'`, `cost_kind`, `field_hash` | Separate from assistant attribution. |
| `tools` | `source_id, session_id, message_id, tool_id PK`, `name`, `created_at`, `ran_at`, `completed_at`, `status`, `executed`, `error_type`, `error_status`, `field_hash` | No content columns. |
| `retry_events` | `source_id, record_id PK`, `event_id` **nullable**, `dedupe_key UNIQUE`, `session_id`, `message_id`, `attempt`, `scheduled_at`, `error_type`, `error_status` | Deterministic semantic `dedupe_key`; historical `retry` object gets synthetic `record_id`, event-derived row uses real `event_id`; `INSERT OR IGNORE` (immutable). |
| `execution_events` | `source_id, record_id PK`, `event_id` nullable, `turn_id` **nullable**, `session_id`, `kind`, `at`, `outcome`, `reason_code`, `error_type`, `error_status` | Synthetic `record_id` when no event ID; `turn_id` null when user boundary unknown; `INSERT OR IGNORE`. |
| `sync_state` | `source_id, session_id, chain_id PK`, `direction`, `cursor`, `filters_json`, `limit`, `complete`, `last_attempt_at`, `last_error_class`, `updated_at` | Cursor + exact filters + page size stored together. |
| `jobs` | `job_id PK`, `source_id`, `session_id`, `scope`, `mode`, `state`, `current_session`, `pages_committed`, `error_class`, `updated_at` | Idempotent start/resume. |
| `meta` | `key PK`, `value` | `schema_version`, `settings`, `aggregate_version` **per scope**, `aggregate_invalidation`, `source_mapping`, watch leases. |

### 5.3 Migrations and idempotency

- `migrate.ts` runs ordered DDL in a transaction on `user_version`; failure → visible `failed` state, file preserved, **no reset**.
- **Mutable extracted rows** (`sessions`, `turns`, `steps`, `compaction_usage`, `tools`) use hash upserts: `INSERT ... ON CONFLICT DO UPDATE ... WHERE excluded.field_hash <> existing.field_hash`, plus the `sessions` custom merge above.
- **Immutable event rows** (`retry_events`, `execution_events`) use `INSERT OR IGNORE` keyed by deterministic `record_id`/`dedupe_key` — duplicate/out-of-order delivery cannot double-count.
- Cumulative snapshots replace only when incoming `cum_observed_at >= stored`; metadata (`archived`, `parent_id`) follows `metadata_observed_at` with equal-timestamp first-wins (§5.2); never add event payloads to them.

### 5.4 Batching, source generation, and retention

- Dirty flags coalesce by session; bounded queue; overflow marks `resync required`. Batch **100–500** compact upserts per generation-checked transaction; live final-step commit covers step + tools + `activity_at`.
- Every resolution/backfill/reconnect/live batch captures `g = currentGeneration()` before the first await, rechecks before any DB write or emit, and discards the **whole batch** on mismatch (no prefix, no completeness change, no hint).

### 5.5 Retention and deletion

Default 90 days (7/30/90/forever); cutoff from `activity_at` only, never `time.updated`. **Clear metric data** needs a panel confirmation token, then deletes rows, resets sync/job state, checkpoints WAL. Uninstall removes the host data dir. Document no at-rest encryption and no guaranteed SSD erasure.

---

## 6. Service API, event filter, backfill, recovery

### 6.1 Panel-facing API edges

**One success envelope:** `{ ok:true, data:<payload>, ...pagination }`. Errors: `{ok:false,error:{code,message,retryable}}` with extension-authored text only (no upstream body/transcript/credential/raw error). Codes: `SOURCE_UNAVAILABLE`, `PERMISSION_REQUIRED`, `NOT_FOUND`, `INVALID_CURSOR`, `RATE_LIMITED`, `CAP_EXCEEDED`, `EVENT_GAP`, `LOCAL_FAILURE`, `CONFIRMATION_REQUIRED`. Bearer required on all routes; timing-safe compare; inbound body byte cap. Responses ≤64 KiB/page.

| Method / path | Behavior |
|---|---|
| `GET /health` | Local-only `{ok:true,version}`; 503 until storage init; <15 s after validation. |
| `GET /v1/status` | Separate `localReady`/`captureState`, generation + changed flag, queue depth, leases, last event/resync times, capabilities. |
| `GET /v1/sessions?limit=&cursor=` | Root + orphan picker; **default 20, cap 100**; `nextCursor`. |
| `GET /v1/session/:sessionId?scope=own\|tree` | **Default `scope=own`**; cached summary + coverage + bounded tree + latest steps + **per-scope `aggregateVersion`**. |
| `GET /v1/session/:sessionId/steps?limit=&cursor=&scope=` | Compact rows; `nextCursor`; default 20, max 50. |
| `GET /v1/session/:sessionId/breakdowns?limit=&cursor=&scope=` | Cursor-paged groups + `overflowCount`; default 20, max 50. |
| `GET /v1/session/:sessionId/tree?limit=&cursor=&scope=tree` | Cursor-paged rows + `overflowCount`; default 100, max 200. |
| `POST /v1/session/:sessionId/backfill` | `{scope, mode:"recent"\|"full"}` → `202` + job ID; **idempotent start/resume** (Resume). |
| `POST /v1/session/:sessionId/backfill/cancel` | **Pause**: stop future pages; data + cursors preserved. |
| `GET /v1/jobs/:id` | State, current session, pages committed, partial/error. |
| `GET/POST /v1/settings` | Retention, archived inclusion, backfill limits. |
| `POST /v1/data/clear` | Confirmation token; clears metrics + sync state. |

`scope=own` = exactly `sessionId`; `scope=tree` = highest reachable root + descendants, each counted once. **All panel cursors are opaque, bound to `(source, scope, settings, sort, data revision)`, and never expose or accept numeric offsets** — an out-of-band change invalidates the chain and restarts it.

### 6.2 OpenCode read adapter

Allowed set only (§2.2 S-04); optional routes fall back to required ones. Enforced by an allowlist in `opencode.ts` plus contract tests that fail on any other path. Both loopback URLs validated, redirects refused. Caps: 8,000,000 bytes per transfer; **20 seconds of upstream inactivity — the timer resets on every incoming chunk and is not a total request deadline** (essential for long-lived SSE and paged reads). **One global semaphore of two upstream reads** shared by live, reconciliation, and backfill.

### 6.3 Event filter and fallback

Full set: `session.created/deleted/archived/unarchived/agent.selected/model.selected`, `execution.started/succeeded/failed/interrupted`, `step.started/first-token/streamed/ended/failed`, `tool.called/success/failed`, `retry.scheduled`, `compaction.ended`, `usage.updated`, `status`, `idle`. **`server.connected` is an expected server marker, not a requested `types[]` entry — include it in the request only if S-06 proves it is an accepted requested filter type.**

**Never:** `session.usage.recorded`, any delta type, `tool.progress`, unfiltered stream. **Minimal fallback subset** (never empty/unfiltered): final-step started/first-token/streamed/ended/failed; execution started/succeeded/failed/interrupted; retry.scheduled; created/deleted/archived/unarchived; compaction.ended; usage.updated; status/idle — expect `server.connected` as a marker. If filtered streaming is unavailable → history-only/degraded.

Coarse tool events: extract allowlisted fields immediately, discard event object and content, enqueue compact IDs/status only. **`usage.updated` and any execution completion (`succeeded`/`failed`/`interrupted`) schedule the debounced `Session.Info` reconciliation**; compaction events also read the newest message tail. Never add event payloads to cumulative values.

### 6.4 Live step flow

`started` → ephemeral row → `first-token` provisional TTFT → `streamed` marks complete (no fabricated TPS) → `ended`/`failed` enqueues **one deduplicated logical final-message retrieval per step** keyed by `(generation, assistantMessageID)` (bounded retry on failure; no per-token or per-tool fetch) → final message upserts authoritative timing/tokens/cost/finish/error/tools/`activity_at` in one generation-checked transaction → recompute per-scope aggregates and emit ≤1 hint/s. If the read fails but the event carried tokens/cost, store those with timing unavailable and retry within the bounded limit.

### 6.5 Backfill algorithm

1. Resolve scope: `own` = session; `tree` = follow `parentID` to highest root (visited set, depth guard 64, cycle → orphan/cycle root), then descendants via `GET /api/session?parentID=<id>`. `fork.sessionID` is not a parent edge. **Archived ancestors/descendants follow the archived-inclusion setting; the policy used is shown in scope/coverage.** Root deletion tombstones known descendants while retaining metrics.
2. Show cached summary immediately.
3. **`mode=recent`: one newest message page per in-scope session, always marked partial.** `mode=full`: start `order=desc&limit=N`, then follow `cursor.next&limit=N` (never `order`) until `next` is absent (per session, root first, then descendants active-first). `cursor.previous` is reverse-only and is not used for backfill. Persist initial order/direction/limit/filters/cursor together; never combine cursor with `order`; omit `type` and group turns locally or use independent single-value chains.
4. Store cursor + filters + page size in `sync_state`; recompute turns as older user messages arrive; update `activity_at` from real activity.
5. Pause via `/backfill/cancel` (data + cursors preserved); Resume via `/backfill` (idempotent); yield ≥100 ms between pages; **on cap/413 invalidate that chain and restart at limit 10, then 1 with dedupe, re-sending `limit` on every cursor-only continuation and using the observed actual page size (limit may not be sticky)**; if a single message still fails, keep event-derived partial metrics and mark partial.
6. Capture generation per page/batch; discard whole batch on change; **on restart resume only active/watched backfills**.
7. Complete only when cursors exhausted, newest tail stable, descendants reconciled, generation current, dirty queue empty. Show indexed progress, never a fake percentage.

### 6.6 Recovery, throttling, source identity, 2.8 guard

- Reconnect on marker/end/cap/restart/host change: bump generation, abort stale reads, `reconnecting → catching_up`, 1/2/4/8/30 s backoff + jitter, read active + first root page, resync watched/dirty, mark event gap, return `live` after first generation-checked commit. No aggressive polling.
- Watch lease 10 min renewed by panel requests; ≤1 safety reconciliation/60 s for busy watched sessions while active.
- `emit` hints contain only `{sessionId, aggregateVersion}`; ≤1/s/root; global <30/s and <256,000 chars/s; drop hints, never metric data.
- **OpenChamber 2.8+ guard (implemented in Stage 5 with the panel badge; Stage 6 is verification-only here):** detect optional `ctx.session.tokens` with a local type guard; display as **OpenChamber cumulative** cross-check with a **mismatch badge** against a *complete* message-derived total; **never add it to session or tree totals** and never use it for subagent/history rollups. Absence on 2.7.3 is normal.

---

## 7. Metric modules and golden-fixture tests

### 7.1 Module map (`src/shared/`)

`coverage.ts` (Coverage/Measure, invalid-rate count), `metrics.ts` (token/cache/time/rate/aggregate formulas; >5,000 tok/s → omit rate + increment `invalidRateCount`, exposed in DTOs; `S==F` unavailable), `tools.ts` (interval union/clip, nearest-rank p50/p95, after-stream residual), `turns.ts`, `tree.ts`, `retries.ts`, `cost.ts` (costSource + always `costKind:"reported_or_estimated"`; warn > max($0.01,1%)), `ids.ts`, `format.ts`. Stage 1 creates **minimal `metrics.ts` only** (one-step golden); Stage 3 expands all modules.

### 7.2 Golden fixtures (`test/fixtures/golden.ts`)

**Step 1** (C=1000,F=1500,S=3500,E=5000; in=1000,out=400,reason=100,read=300,write=100; cost=0.02; tools A 3550/3600/4200, B 3700/3800/4300): TTFT=500, stream=2000, afterStream=1500, generatedTokens=500, generatedTPS=250, visibleTPS=200, prompt=1400, total=1900, cacheHitRate=300/1400≈21.428571%, tool union `[3600,4300]`=700, otherAfterStream=800.

**Step 2** (C=6000,F=6200,S=7000,E=7100; in=500,out=200,reason=0,read=200,write=0; cost=0.01): TTFT=200, stream=800, afterStream=100.

**Combined:** input=1500, output=600, reasoning=100, cacheRead=500, cacheWrite=100, prompt=2100, generated=700, total=2800, cost=0.03, avgTTFT=350, stream=2800, generatedTPS=250, visibleTPS≈214.285714, afterStream=1600, cacheHitRate≈23.809523%.

**Nearest-rank percentile fixture:** durations `[10,20,30,40,100]` → p50=30, p95=100.

**Negative/coverage cases:** missing timestamp → unavailable not negative; `F>S`; zero stream → no TPS; explicit zero tokens → TPS 0; rate >5,000 → omitted + `invalidRateCount` increment; p50/p95 unavailable at zero valid durations; residual invalidated by one executed tool with invalid timing overlapping `[S,E]`; cohort mismatch — numerator and denominator must come from the identical step set with coverage `known/total`.

### 7.3 Other unit tests (Stage 3)

Missing-vs-zero tokens/cost; cumulative vs attributed; weighted TPS vs arithmetic TTFT; turn grouping with partial first/last turns; retry/failure dedupe; orphan/cycle/fork/archive/delete-cascade; per-scope aggregate invalidation and own-vs-tree rollups; source namespace selection and whole-batch discard; retention from `activity_at`.

---

## 8. Panel/UI structure

Single entry, rail panel + full page. `applyHostReady(ctx, document.documentElement)` on every snapshot; mount once, update in place; all data via `host.serviceRequest`, hints via `host.onServiceEvent` (refresh triggers, never data). **Scope defaults to `own`**; `styles.css` imported by `main.ts` and shipped as `panel/main.css`.

### 8.1 Rail panel (~360 px): header (title/short ID) → scope toggle → status + last update → four tiles (session/sum-of-totals recorded cost, cumulative tokens, avg TTFT, avg generated TPS) → time composition (Stream / After stream, tool occupied beneath) → token composition (step-attributed, cache read/write, compaction + remainder separate) → collapsible Steps / Agents-Models / Subagents / Tools / Retries-failures → footer (Refresh, backfill pause, settings, privacy).

### 8.2 Sections and full page

- **Steps:** paginated compact rows, expand to formulas + coverage only; no message content; show invalid-rate count when present.
- **Agents/Models:** tabbed table, identity `providerID/model.id#variant`, share bar, sortable, `nextCursor` + `overflowCount` + **Load more**.
- **Subagents:** tree rows own vs tree-inclusive, history/state, depth/orphan marker; selection changes scope only.
- **Tools:** name, calls/executed, statuses, success rate, p50/p95, cumulative + per-step union time; no content.
- **Retries & failures:** separate counters; persistent "Retries are complete only for the period observed live…" notice.
- **Full page:** same components + root picker, coverage/progress, source-changed notice, backfill controls, settings/privacy, glossary; **2.8 cumulative cross-check with mismatch badge** where available.
- All lists render `nextCursor`/`overflowCount`; no offsets; cached values retained while refreshing; distinct empty/partial/offline/permission/failed/unknown/zero states; every cost surface labeled **Recorded cost** with the reported/estimated caveat.

### 8.3 Accessibility, responsiveness, verification

UI kit + host theme tokens; theme-token CSS only; CSS bars, no chart dependency; match built-in telemetry density. Keyboard focus, non-color status, labeled bars, `aria-live="polite"` for capture state only, reduced motion, no layout shift, 360 px wrapping/coarse pointer, escape untrusted text. **Verification is twofold:** happy-dom panel tests **plus a real browser/host check** at 360 px and desktop covering theme switching without remount, focus visibility, and coarse-pointer sizing (Stage 5/6 evidence).

---

## 9. Test plan, release gates, and evidence

### 9.1 Test layers

- **Unit** (§7), **Contract** (allowed routes/cursors/filter/no `usage.recorded`/caps/bearer/two destinations), **Integration** (fake SSE + temp SQLite: health, live step, duplicate/out-of-order, pagination, source switch, failure matrix, throttling, leases, clear/retention, migrations), **Panel** (mocked host + per-file happy-dom; stale-request generation guards; scope/tab state; overflow loading; states; a11y), **Privacy** (§9.3), **Perf** (§9.2). All hermetic. Real-host evidence is split: **Stage 0 isolated 2.7.3 floor-host smoke tests** (S-01/02/03/04/06/09/11) plus **Stage 6 cross-platform and full release smoke matrix** (§20.7); neither is part of `npm test`.

### 9.2 Performance plan (RB-08)

Budgets: idle <0.2% core / RSS ≤64 MiB; 5-min live <1% / ≤64 MiB; sustained backfill <10% with yield; cached panel p95 ≤250 ms; cold chat p95 ≤1 s; event→final p95 ≤2 s; ≤1 hint/s/root, <30/s, <256,000 chars/s.

**Measurement protocol:** instrument the service as a **child process** and sample CPU/RSS via OS process counters; run **60 s idle, 5 min live, and sustained backfill** workloads; issue **≥100 cached and ≥100 cold** panel requests; collect **≥100 event-to-final-step observations**; **retain raw samples** with `spike/report.md` as gate evidence. Architectural guarantees (no plugin/delta/write, **one deduplicated logical final-message retrieval per step** with bounded failure retries) are asserted by static/contract tests. Model TPS/TTFT deltas recorded only; RB-09 remains open.

**RB-08 stays `pending-release` until this evidence exists and passes.**

### 9.3 Security / privacy plan (RB-07)

Canaries (unique strings) in user/assistant text, reasoning, tool input/output/content/metadata **in messages and in every subscribed coarse event**, raw errors/bodies, paths, command text, plus **fake credential values** in env/headers. Exercise live ingestion + full backfill into temp DB; scan SQLite pages/WAL, redacted logs, queues, hints, and all panel DTOs. Assert schema has no forbidden columns; static-check exactly two loopback destinations with redirect refusal; parameterized SQL and encoded IDs; timing-safe bearer + inbound body cap; debug logging off/redacted. **RB-07 stays `pending-release` until the full canary suite passes with §9.4 evidence.**

### 9.4 Release gate matrix (status is authoritative)

| Gate | Status now | Evidence required to reach `pass` | Blocks |
|---|---|---|---|
| **RB-01** Floor host contract | `pass` if S-01/02/03/11 green; else `fail` | `spike/report.md` §2.2 results; 15 s readiness; two loopback destinations | Stage 1 start |
| **RB-02** OpenCode 2.3.2 read/event/cursor | `pass` only with **actual-floor** S-04/S-06 smoke evidence + real S-05/S-07 captures; else `fail` | §2.2 results (real vs fake labeled) + contract tests; `usage.recorded` absent; `Model.Ref.id` | **Stage 1 start** |
| **RB-03** Persistence runtime | `pass (Windows)` / `pending-release (macOS, Linux)` | S-09 host-runtime results on all three OSes, no flags/native build | Persistence sign-off; release for cross-platform |
| **RB-04** Cumulative accounting scope | `pass` only if S-08 = per-session on real floor captures; else `fail` | S-08 classification + golden/cost tests; revision if not per-session | **Stage 1 start** |
| **RB-05** Source-switch atomicity | `pending-release` | Integration test: old reads finish after switch, no stale prefix commit/completeness/emit | Release |
| **RB-06** Transport degradation | `pending-release` | S-10 classification + integration tests for 413/8 MB/20 s/SSE cap/redirect → partial/gap, no content stored | Release |
| **RB-07** Privacy canaries | `pending-release` | §9.3 suite green across DB/WAL/logs/queues/events/DTOs including all coarse events + fake credentials | Release |
| **RB-08** Resource budgets | `pending-release` | §9.2 protocol and budgets green with retained raw samples | Release |
| **RB-09** Model-impact protocol | `n/a-non-gating` | Benchmark protocol agreed; results recorded | Never (non-gating) |

No gate may be marked `pass` without the evidence named above. **RB-01, RB-02, and RB-04 all block Stage 1 start; RB-03-Windows passes Stage 0 while macOS/Linux stay `pending-release`; RB-05, RB-07, RB-08 (and RB-06) stay `pending-release` until their named evidence exists.** AC-01…AC-12 (SPEC §19) are checked at release; real-host smoke matrix (SPEC §20.7) is Stage 6 evidence.

> **Current status supersedes this plan's initial gate table:** RB-07 is `pass` (Stage 4 ten-canary suite; no evidence owed). RB-08 is **`accepted-deviation` (not pass)** and AC-10 is **`accepted-with-deviation`** by explicit owner acceptance of the live RSS overage (`docs/RELEASE_DECISION.md`). Two full uninstrumented exact runs on Node v24.22.1 / hash `6233c77d…` measured live RSS at 67,358,720 B and 69,947,392 B above the ceiling, with all other budgets passing; the results are not rewritten as a pass and diagnostics do not supersede them. No further performance remediation, rerun or service change is authorized. Status is local use with documented deviations, not full release validation. Deferred items: `TODO.md`; future strands: `FUTURE_SPEC.md`.

---

## 10. Deferrals, non-goals, risks

### 10.1 Deferred / out of MVP

No plugin, prompt/model integration, delta subscriptions, live token TPS graph, transcript/reasoning/tool-content display or export, billing/catalog calls, budgets/alerts, title/generate attribution, **Console request-log scraping or any Console reconciliation (SPEC §18 future-only)**, cross-project dashboard, name/context lookups, session/file mutation, cloud sync/telemetry/external network, built-in panel changes. VS Code unsupported (documented). 2.8 cumulative fields are cross-check only. RB-09 protocol deferred, non-gating.

### 10.2 Risks and mitigations

| Risk | Severity | Mitigation |
|---|---|---|
| 2.7.3 differs from docs; only 2.8 installed | High | Isolated side-by-side 2.7.3 installer; Stage 0 STOP on `fail` |
| Owner artifacts/datasets/runners unavailable | High | Mark evidence `pending`, STOP, request owner help (§0.1) |
| Cumulative snapshots subtree-inclusive/unavailable/ambiguous | High | S-08 four-way classification; only per-session passes; revise §12 |
| `node:sqlite` unavailable in host runtime | High | S-09 all OSes; STOP/re-plan unless equivalent bundled fallback meets semantics + budgets |
| SSE filter/cursor differences on 2.3.2 | High | Isolated-floor-host acceptance smoke tests + real sanitized captures; fake streams only for volume; pinned fixtures, minimal fallback subset |
| 8 MB cap blocks large messages | Medium | 50→10→1 pages, event-derived partials, explicit partial coverage |
| Source fingerprint ambiguous | Medium | Fixed anchors + sorted projects + generations + separate namespaces |
| Historical retries / title-generate usage unrecoverable | Medium | Explicit coverage notices, no fabricated attribution |
| Permission wait inseparable from after-stream | Medium | **After stream** + separate tool occupied time |
| Coarse event content / fake credentials leak | High | Immediate allowlist extraction, compact-only queues, RB-07 canaries |
| Overlap with built-in Usage/telemetry | Low | Durable per-chat/subagent drill-down positioning |
| Unreproducible benchmark | Medium | Architectural guarantees + CPU/RSS gates; RB-09 open |
| Shell/Node mismatch (22.23.5 vs host 24.14+) | Medium | S-09 host version drives `@types/node` and service target |

---

## 11. Ordered implementation checklist (dependency order)

Sequential unless noted; **one stage per worker run; stop at every gate**. Statuses use §2.3 vocabulary.

**Stage 0 — Spike (non-mutating toward OpenCode/host; isolated spike artifacts permitted; gate: all floor-contract experiments)**
1. Install 2.7.3 **side-by-side** from `<floor-installer>` (separate user-data dir; leave 2.8 intact); record exact app + bundled OpenCode versions. *Prerequisite: owner artifact.*
2. **Phase-1 pins:** hand-author `package.json` with exact tooling versions + exact floor SDK pin, `@types/node` temporarily at shell version; `npm install` → `package-lock.json`. **Phase-2 pins:** after S-02/S-09 report host Node, repin `@types/node` exactly, reinstall, and record both passes as evidence. **Do not run typecheck/build in Stage 0** (`tsconfig.json`, `scripts/build.mjs`, and `src/` do not exist); defer both to Stage 1.
3. S-01 manifest acceptance (fields individually + combined) on the isolated floor host. → RB-01
4. S-02 env/load path + service target; S-03 15 s readiness + timing-safe bearer; S-11 callback loopback/timeout/redirect/limits/no-third-destination. → RB-01
5. S-04 allowlist verification + **safe allowed-GET acceptance smoke on the isolated floor host** (no forbidden-route probing); S-06 **filtered-stream acceptance smoke on the isolated floor host** + fake event volume/fallback, with `server.connected` treated as an expected marker unless proven requestable; S-05 cursor behavior from **real sanitized floor captures** (fake only for volume) and S-07 shape checks from **real captures**. → RB-02
6. S-08 four-way cumulative classification from **real sanitized floor captures** — only per-session passes; else STOP + revise SPEC §12. → RB-04
7. S-09 `node:sqlite` on the **real isolated floor host** (Windows now; macOS/Linux evidence is release-only/Stage 6). → RB-03
8. S-10 transport classes against fake streams (20 s = inactivity with chunk-reset timer; RB-06 evidence only); S-12 privacy dry run (RB-07 evidence only).
9. Finalize `spike/report.md` with §9.4 statuses and evidence sources. **Gate: S-01, S-02, S-03, S-04, S-05, S-06, S-07, S-08, S-09-Windows, S-11 = `pass` or owner-approved reduction; RB-01 and RB-02 = actual-floor `pass`; RB-03 = Windows `pass`; RB-04 = per-session; exact pins and lockfile recorded; no `fail`; RB-05, RB-06, RB-07, RB-08 and cross-platform RB-03 = `pending-release`.** STOP/request owner if prerequisites are missing.

**Stage 1 — Vertical thin slice (one worker run)**
10. `tsconfig.json`, `vitest.config.ts`, `scripts/build.mjs`, CSS pipeline (W1); scaffold `contracts.ts`, `coverage.ts`, **and minimal `src/shared/metrics.ts` with the one-step golden test** (C2). **First `npm run typecheck` and `npm run build` run here** — deferred from Stage 0 because configs and `src/` did not exist.
11. Scaffold `env.ts` + `auth.ts` + `main.ts` (validate env, timing-safe bearer, body cap, **bind loopback early but `/health` returns 503 until storage is initialized**, SIGTERM shutdown). *(S-03 green)*
12. `migrate.ts` + `store.ts`: schema v1, WAL + `synchronous=NORMAL`, batch upsert/merge helpers, generation guard — **then flip `/health` to 200** (C2).
13. `opencode.ts` + `schemas.ts`: allowlisted GETs, global semaphore(2), one root session read, `Model.Ref` normalization.
14. `ingest.ts` + `source.ts` + **minimal `live.ts`** (filtered SSE, generation tagging, deduplicated single final-message reads with bounded retries); allowlist extraction, anchors/generation, one live step transaction (C2).
15. `reconcile.ts` (Session.Info on `usage.updated` **and execution completion**) + `api.ts` (envelope, defaults, cursors, `/v1/status`, `/v1/session/:id`, summary with per-scope aggregate version + invalid-rate count) + `emit.ts`.
16. `panel/index.html` + `styles.css` + minimal `main.ts`/`host.ts`/`summary.ts`/`components.ts`; commit built `panel/main.js`, `panel/main.css`, `service/main.js`.
17. Integration test: fake upstream live step → DB → summary API → panel. **Gate reached; RB-01/02/03-Windows/04 already `pass` from Stage 0, no deferred gate promoted.**

**Stage 2 — History, tree, scopes**
18. `backfill.ts`: `recent`/`full` modes, cursor chains, idempotent start/resume, pause/cancel, archived policy, cap/413 chain restart, restart-only-active/watched.
19. `tree.ts` full root/descendant/cycle/archive/delete logic and `own`/`tree` scopes on all routes.
20. Recent picker (`/v1/sessions` default 20/cap 100), bounded tree (`overflowCount`), settings/retention/clear.
21. Pagination/backfill/tree/source-switch tests: descending and ascending `cursor.next&limit` chains with strict ordering/zero overlap/terminal cursors, `cursor.previous` reverse-only, cursor+order 400 in all variants, non-sticky limit with actual page size, root/descendant `parentID`-preserved continuations, and restart continuation from persisted chain state. **Gate: RB-05 test exists but status stays `pending-release`.**

**Stage 3 — Metrics completeness**
22. **Expand** `metrics.ts` and add `tools.ts`/`turns.ts`/`retries.ts`/`cost.ts` + full golden/percentile fixtures (C2: expand, not create).
23. Full breakdown/steps/tools/failures routes with `nextCursor`/`overflowCount`; accounting separation; per-scope aggregate versions. **Gate: AC-02/03/06/07 green.**

**Stage 4 — Recovery and privacy**
24. **Expand** `live.ts`: filter negotiation + minimal fallback subset, dirty queue, backoff, event gaps, watch leases, 413/8 MB/20 s/redirect classification (C2: expand, not create).
25. Throttling/per-scope versions, resync, generation-checked batches.
26. Full canary suite (all subscribed coarse events + fake credentials) + log redaction + destination static check. **Gate: RB-05/06/07 → `pass` with §9.4 evidence.**

**Stage 5 — Full UX**
27. All sections, `nextCursor`/`overflowCount` Load more, root picker, backfill controls, settings/privacy, glossary, **2.8 `ctx.session.tokens` type guard + OpenChamber cumulative cross-check with mismatch badge (never added to totals)**.
28. Full page, theme handling, a11y, responsive; **happy-dom tests + real browser/host 360 px/desktop/theme/focus/coarse-pointer check**. **Gate: AC-11 green.**

**Stage 6 — Hardening and release**
29. **Verification-only** 2.8 cross-check on a 2.8 host (guard/badge already implemented in Stage 5); §9.2 measurement protocol with retained raw samples; macOS/Linux S-09 evidence.
30. Packaging: committed JS/CSS/HTML artifacts, `verify:manifest`, `smoke:install` in `check`; README trust/privacy notices, isolated-install note, unsupported-VS Code note.
31. Release review: assemble RB-01…RB-08 evidence, mark statuses per §9.4, check AC-01…AC-12, RB-09 open/non-gating. **RB-03 cross-platform and RB-08 must be `pass`; no commit or push without explicit owner instruction.**

---

*End of plan v1.2. No implementation code, commits, or pushes were performed in this phase.*

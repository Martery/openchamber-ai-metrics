# OpenChamber AI Metrics Extension — Specification

- **Status:** Implementation-ready MVP specification
- **Spec version:** 1.0
- **Date:** 2026-11-27
- **Target:** OpenChamber 2.7.3+ with OpenCode 2.3.2 as the floor contract; newer OpenCode/OpenChamber versions are optional compatibility targets
- **Repository:** `<repo>`

## 1. Executive summary

Build a local OpenChamber extension that adds a companion **AI Metrics** panel and full-page view for a selected chat and its subagents. It computes durable, per-step and rolled-up analytics from OpenCode's recorded assistant messages: token and cache usage, recorded cost, time to first token, average generation throughput, stream time, after-stream time, tool timing, retries, failures, and model/agent breakdowns.

The extension has two parts:

1. A sandboxed OpenChamber panel built with `@openchamber/sdk` and `@openchamber/sdk/ui`.
2. A host-managed local service with `provides: ["opencode"]`, read-only access to the host's current OpenCode server, and a small local metrics database.

There is **no OpenCode plugin** in the MVP. The service never subscribes to text, reasoning, or tool-input delta events. It consumes coarse lifecycle events and fetches completed assistant messages, so it does not add per-token work to OpenChamber's streaming approval/policy path.

The service persists only compact metric records. It never persists prompts, assistant text, reasoning, tool inputs, tool outputs, file contents, raw event bodies, or raw error messages.

## 2. Normative language and source baseline

- **MUST / MUST NOT** are release requirements.
- **SHOULD** is the default implementation choice; deviation needs a reason in the final handoff.
- **MAY** is optional and must not expand MVP scope without agreement.

The design is based on these contracts, reviewed on 2026-11-27:

- OpenChamber extension SDK and Host API: <https://docs.openchamber.dev/sdk>, <https://docs.openchamber.dev/sdk/host>, <https://docs.openchamber.dev/sdk/ui>.
- Guest service contract, including `provides: ["opencode"]`: <https://github.com/openchamber/openchamber/blob/main/packages/sdk/GUEST_SERVICES.md>.
- OpenCode V2 HTTP API: <https://opencode.ai/docs/api> and its OpenAPI document.
- OpenChamber's built-in telemetry and usage presentation as visual/semantic references, not as code to copy into the extension.

Current `main` documentation can be newer than the 2.7.3 floor. The implementer MUST validate every manifest field and read route against an actual 2.7.3 host before release.

## 3. Problem statement

OpenChamber already shows useful current-session context and turn statistics. Those views do not, by themselves, provide an extension-owned, durable analytics store that can:

- backfill a long chat page by page without loading its transcript into the panel;
- follow `session.parentID` to produce distinct **own-session** and **chat-plus-subagents** rollups;
- attribute every assistant step to the agent and model that actually produced it, even if the session later switches model or agent;
- retain compact historical metrics across panel reloads and OpenCode reconnects;
- distinguish model streaming from time after the stream, including tool execution and other waiting;
- report retries and failures observed live without claiming complete historical retry coverage when no event replay exists;
- show recorded cost with honest provenance instead of presenting it as invoice truth;
- do all of this without intercepting model output or adding meaningful overhead to generation.

This extension is a companion analytics surface. It does not replace or modify OpenChamber's built-in AI performance, Context, Work Status, or Usage pages.

## 4. Product goals and non-goals

### 4.1 Goals

1. Explain where a chat's tokens, recorded cost, and time went.
2. Compare assistant steps, agents, models, and subagents within one root chat.
3. Make partial history and missing measurements explicit rather than showing misleading zeroes.
4. Remain useful live and after reloads, with idempotent ingestion and reconnect recovery.
5. Have no meaningful effect on model TPS or TTFT.
6. Keep sensitive content out of persistent storage and outbound network traffic.

### 4.2 MVP scope

- One OpenChamber rail panel and one full-page view using the same UI entry.
- Current-chat metrics plus a paginated picker for recent root chats known to the service.
- Per-session and recursive subagent-tree scope.
- Durable storage of sessions, cumulative session accounting observations, assistant steps, compaction usage, turns, tool-call metrics, retry/failure records, coverage state, and sync cursors.
- Lazy, paginated message backfill for the selected session and, for tree scope, its resolved root and descendants.
- One filtered OpenCode event stream for live updates.
- Per-step and aggregate metrics defined in section 8.
- Agent and model breakdowns, subagent rollups, tool timing, and retry/failure summaries.
- Optional use of OpenChamber 2.8+ cumulative host token fields as a clearly labeled cross-check.
- Local controls for history scope, archived-session inclusion, retention, pausing backfill, and clearing metric data.
- Web/desktop/server-hosted OpenChamber. A responsive panel MAY opt into mobile; VS Code is not supported because it does not load OpenChamber extensions.

### 4.3 Explicit non-goals

- No OpenCode plugin, prompt interception, tool wrapper, or model-provider integration.
- No subscription to `session.text.delta`, `session.reasoning.delta`, `session.tool.input.delta`, or compaction deltas.
- No exact live token-by-token TPS graph. Average TPS appears after an assistant step completes.
- No transcript search, message rendering, reasoning display, tool-input/output display, or conversation export.
- No provider billing API calls, invoice reconciliation, spend alerts, budgets, or payment data.
- No attribution of title-generation or one-off generation usage to chats, models, or agents unless a future public API exposes it.
- No Console synchronization in the MVP.
- No cross-project or account-wide dashboard. OpenChamber's built-in Usage page remains the place for that.
- No agent display-name directory lookup; the read grant does not include `/api/agent`.
- No model catalog or context-window lookup. Context-window fill is not usage.
- No automatic opening or mutation of sessions, prompts, tools, permissions, configuration, or files.
- No cloud sync, telemetry, crash reporting, or external network calls in the MVP.
- No modification of OpenChamber's built-in metrics panel or stores.

## 5. Users and use cases

| User | Primary questions | MVP path |
|---|---|---|
| Individual developer | Was this chat slow because of TTFT, generation, tools, or waiting? Which model/agent was expensive? | Open current chat, compare stream vs after-stream, inspect steps and breakdowns. |
| Developer using subagents | How much did the root chat cost itself versus its children? Which subagent dominated time or failures? | Select **Chat + subagents**, expand tree, compare own vs rolled-up rows. |
| User returning to old work | What happened in a long historical chat without loading the whole conversation? | Select a recent chat, use cached summary, let paginated backfill continue. |
| Privacy-conscious user | What exactly is retained, and can it be removed? | Read privacy notice, inspect retention settings, clear local metrics. |
| Maintainer diagnosing failures | Were there retries, failed model steps, failed tools, or interruptions? | Open **Retries & failures** with coverage and event timing. |

## 6. Terminology and attribution rules

### 6.1 Terms

- **Source instance:** the OpenCode server currently exposed by OpenChamber to the service.
- **Session:** an OpenCode chat session.
- **Root chat:** a session whose `parentID` is absent, or the highest reachable ancestor of a selected child.
- **Subagent session:** a session whose `parentID` names another session.
- **Assistant step:** one assistant message. A chat turn can contain several assistant steps separated by tool execution.
- **Turn:** assistant activity after a `user` message and before the next `user` message in the same session.
- **Own scope:** metrics from one session only.
- **Tree scope:** metrics from one root plus all reachable descendants, with each session counted once.
- **Recorded cost:** the numeric USD `cost` recorded by OpenCode on an assistant message, compaction message, or cumulative session snapshot.
- **Coverage:** whether a value is known for all eligible records, some records, or none.

### 6.2 Session tree construction

1. `session.parentID` is the only parent/child authority.
2. Resolve the selected session's root by following `parentID` until absent or already visited.
3. Discover descendants recursively with paginated `GET /api/session?parentID=<id>` reads.
4. Use a visited set and a depth guard of 64. A cycle is invalid data: stop traversal, mark the selected session as an orphan/cycle root, and never loop.
5. A missing parent does not attach a child to an unrelated chat. Treat it as an orphan root for display and mark the reason.
6. `session.fork.sessionID` is not a parent edge. Forks are independent sessions unless `parentID` explicitly says otherwise. Copied history in a fork is activity of that fork and is not deduplicated against its source.
7. Recompute affected tree membership when sessions are created, deleted, or their parent metadata changes.
8. On `session.deleted`, tombstone that session. If it is a root, tombstone all locally known descendants while retaining their metrics; apply the same tombstone to later-discovered descendants of a deleted parent. `session.archived`/`session.unarchived` update archive state and invalidate affected tree summaries.
9. Archived sessions are included only when the user enables **Include archived chats**. The current scope and coverage must say which policy was used.

### 6.3 Per-step attribution

- Agent, provider, model, and model variant come from the **assistant message**, not the session's current selection.
- Missing attribution is grouped under an explicit **Unknown** bucket.
- Changing agent/model later in a session does not rewrite earlier steps.
- A subagent's tokens, cost, tools, retries, and failures belong to that subagent and its step-level agent/model. They are not reassigned to the parent agent.
- Tree totals are additive only for disjoint session/step records. A step MUST NOT appear in both an own rollup and an additional subtotal when calculating a tree total.

### 6.4 Concurrency and time rollups

- Token, cost, tool-call, retry, and failure counts are additive across sessions.
- TTFT is an arithmetic mean across valid assistant steps.
- Generation TPS is a ratio of summed generated tokens to summed valid stream duration, not an average of per-step rates.
- Stream and after-stream durations are **cumulative step time**. Parallel subagents can make their sum larger than wall-clock tree time.
- The UI MAY show a tree active span from earliest start to latest completion, but MUST label it **active span**, not summed duration.
- Do not sum child wall-clock durations and call the result root-chat duration.

## 7. Architecture

### 7.1 Components

```text
OpenChamber host
  ├─ sandboxed panel/page (@openchamber/sdk + UI kit)
  │    └─ host.serviceRequest(...)
  └─ local service process (provides: ["opencode"], keepRunning: true)
       ├─ authenticated loopback HTTP API for the panel
       ├─ filtered GET /api/event subscriber
       ├─ paginated session/message reader
       ├─ normalizer + metric aggregator
       └─ SQLite metrics store in OPENCHAMBER_SERVICE_DATA_DIR
            ├─ read-only GET requests to OPENCHAMBER_OPENCODE_URL
            └─ throttled emit calls to OPENCHAMBER_HOST_CALLBACK_URL
```

### 7.2 Required manifest shape

The final package MUST use this shape, with only presentation fields adjusted:

```json
{
  "name": "@local/openchamber-ai-metrics",
  "version": "1.0.0",
  "openchamber": {
    "apiVersion": 1,
    "engines": { "openchamber": ">=2.7.3" },
    "id": "ai-metrics",
    "name": "AI Metrics",
    "icon": "bar-chart-2",
    "contributes": {
      "panel": { "entry": "panel/index.html", "mobile": true },
      "page": true,
      "service": {
        "entry": "service/main.js",
        "runtime": "host",
        "provides": ["opencode"],
        "keepRunning": true
      }
    }
  }
}
```

- Do not list `opencode` in `contributes.capabilities`; the service role adds it implicitly.
- Do not request `sessions`, `prompt`, `files`, `conversation`, `transcript`, `sessionControl`, `shells`, or `model` capabilities for the MVP.
- Do not declare `sessionEvents`; the service's filtered OpenCode event subscription is sufficient and avoids a second event channel.
- Do not declare an OpenCode plugin, integration account, external origin, socket binding, or executable permission.
- `keepRunning: true` is required so live capture is not tied to panel requests. The service still has zero polling work when idle.

### 7.3 Proposed source layout

This is the intended implementation layout, not files created by this specification:

```text
package.json
README.md
SPEC.md
src/shared/contracts.ts       # service/panel DTOs and validation
src/shared/metrics.ts         # pure formulas and aggregation
src/service/main.ts           # loopback server, auth, lifecycle
src/service/opencode.ts       # allowed-read client and schema normalization
src/service/store.ts          # SQLite schema, migrations, bounded transactions
src/service/ingest.ts         # message/tool/event extraction and deduplication
src/service/live.ts           # filtered SSE, dirty queue, reconnect/resync
src/service/backfill.ts       # lazy paged history and job state
src/service/api.ts            # panel-facing routes
src/panel/main.ts             # host connection and state orchestration
src/panel/*.ts                # summary, steps, breakdowns, tools, failures, settings
panel/index.html
panel/main.js                 # built browser IIFE, committed for installation
service/main.js               # built Node entry, committed for installation
test/fixtures/*
```

Use plain TypeScript modules, the SDK UI kit, and small pure functions. Avoid a state-management framework, chart library, ORM, or plugin abstraction unless a concrete need appears.

### 7.4 Runtime adapters

- Pin floor contract fixtures and client behavior to **OpenCode 2.3.2**. Prefer a narrow `fetch` adapter for the allowed GET routes unless a generated client can be pinned to that exact contract without pulling newer assumptions.
- Normalize `Model.Ref` as `{ id, providerID, variant? }`; map `model.id` to the internal model ID. Do not read or expect `modelID` on `Model.Ref`.
- A small OpenCode adapter normalizes the documented V2 message/event shapes into internal DTOs.
- A host-feature adapter detects optional `ctx.session.tokens` and `ctx.session.context` fields with local type guards. Their absence on 2.7.3 is normal; do not require a newer SDK type to compile the floor build.
- If a single-message or active-session optimization is unavailable on the floor version, fall back to the required session-list/message-list routes.
- Never fall back to V1 APIs, `/openapi.json` through the restricted role, an unlisted route, or a separately discovered OpenCode server.

### 7.5 Packaging

- Use a 2.7.3-compatible `@openchamber/sdk` and an OpenCode 2.3.2-pinned client or narrow fetch adapter.
- Compile the floor panel against the 2.7.3 SDK. Access optional 2.8 `session.tokens`/`context` through local type guards, or explicitly test a newer bundled SDK as a separate compatibility build.
- Build the panel as a classic browser IIFE and the service as a Node entry runnable through the host runtime.
- Ship built `panel/main.js` and `service/main.js`; OpenChamber does not install dependencies or compile TypeScript for an installed extension.
- Commit the lockfile and built artifacts needed for installation; keep `node_modules/` ignored.
- Run the SDK guest manifest check and a folder-install smoke test as part of the build.
- Do not depend on post-install native compilation.

## 8. Metric definitions and formulas

All timestamps are finite epoch milliseconds. All token counts are nonnegative integers as recorded by OpenCode. All costs are finite nonnegative USD numbers. Invalid, negative, out-of-order, or missing timestamps produce an unavailable measurement, not a guessed value.

### 8.1 Token fields

For one assistant step:

| Field | Definition |
|---|---|
| `inputTokens` | `tokens.input`: uncached input tokens. |
| `outputTokens` | `tokens.output`: visible/generated output tokens reported by OpenCode. |
| `reasoningTokens` | `tokens.reasoning`. |
| `cacheReadTokens` | `tokens.cache.read`. |
| `cacheWriteTokens` | `tokens.cache.write`. |
| `promptTokens` | `inputTokens + cacheReadTokens + cacheWriteTokens`. |
| `generatedTokens` | `outputTokens + reasoningTokens`. |
| `totalTokens` | `promptTokens + generatedTokens`. |

Missing token subfields are unknown. Do not silently turn a missing field into zero when calculating coverage. An explicitly recorded zero is known zero.

The current context-window size is not a usage total and MUST NOT be added to these fields.

`Session.Info.tokens` uses the same component shape as a cumulative per-session snapshot. Persist it with `observed_at`. Own-session total-token headlines prefer that snapshot; tree total-token headlines sum disjoint session snapshots with coverage. Assistant-step token/cache breakdowns remain step-attributed, and compaction tokens remain separate. If cumulative snapshots are unavailable, show indexed subtotals as partial rather than session totals.

### 8.2 Cache metrics

```text
cacheHitRate = cacheReadTokens
             / (inputTokens + cacheReadTokens + cacheWriteTokens)
```

- Return unavailable when the denominator is zero or any required field is unknown.
- Clamp display to 0–100% only after validating source values; retain the raw ratio in exports/DTOs.
- Aggregate cache hit rate from summed numerator and denominator across valid steps.
- For session/tree headline cache rate, use cumulative session snapshot components with session coverage; label step-derived composition separately.
- Show cache-read and cache-write token counts separately. Cache writes are not cache hits.

### 8.3 Time metrics per assistant step

Let:

- `C = time.created`
- `F = time.firstToken`
- `S = time.streamed`
- `E = time.completed`

| Metric | Formula | Validity |
|---|---|---|
| Step wall time | `E - C` | `E >= C` |
| TTFT | `F - C` | `F >= C`; `F <= E` when `E` exists |
| Stream time | `S - F` | `S >= F`; `S <= E` when `E` exists |
| After-stream time | `E - S` | `E >= S` |
| Generated TPS | `(output + reasoning) / ((S - F) / 1000)` | Valid stream time `> 0`; token fields known |
| Visible TPS | `output / ((S - F) / 1000)` | Valid stream time `> 0`; output known |

Additional rules:

- `firstToken` is the required TTFT source. Do not substitute a text-part start time in the MVP.
- TTFT includes whatever OpenCode recorded between assistant-step creation and first token; it is not necessarily pure network latency.
- After-stream time can include tool execution, permission/user wait, scheduling, retry delay, provider finalization, and other work. Label it **After stream**, not **tool wait**.
- If `S == F`, TPS is unavailable rather than infinite.
- Reject non-finite values and generated/visible rates above 5,000 tokens/s as likely timestamp or data anomalies. Keep the raw step but omit the invalid rate and increment a data-quality count.
- A step with no output but a valid stream duration has a valid TPS of zero if its token counts are explicitly known.

### 8.4 Aggregate latency and throughput

Build a matched cohort for each rate before summing anything:

- **Generated TPS cohort:** steps with known `output` and `reasoning`, valid `F`/`S`, and `S > F`.
- **Visible TPS cohort:** steps with known `output`, valid `F`/`S`, and `S > F`.
- The numerator and denominator for a rate MUST come from the exact same cohort. Never sum token counts from one set of steps and stream durations from another.

Across the generated cohort of `n` steps, and separately across the visible cohort:

```text
avgTTFTms = sum(TTFT_i) / n
streamMs  = sum(streamTime_i)
generatedTPS = sum(generatedTokens_i) / (sum(streamTime_i) / 1000)
visibleTPS   = sum(outputTokens_i) / (sum(streamTime_i) / 1000)
afterStreamMs = sum(afterStreamTime_i)
```

- TTFT uses an unweighted arithmetic mean over steps with valid TTFT.
- TPS uses a stream-time-weighted ratio of sums over its matched cohort.
- Each aggregate reports cohort size and total eligible step count as coverage.
- Do not combine generated TPS and visible TPS under one ambiguous label.

### 8.5 Turns

- A `user` message starts a turn. Assistant steps up to the next `user` message belong to it.
- Synthetic, system, compaction, and tool-result messages do not start a new turn in the MVP.
- Retries remain in the same assistant step/turn.
- If backfill begins in the middle of a turn, mark that turn partial until its starting user message is found.
- A failed execution with no assistant message still produces a session-level execution failure record when observed live. Attach it to the current turn only when that turn's user boundary is known; otherwise leave it session-scoped.
- Turns are scoped to one session. Do not stitch parent and subagent sessions into one synthetic turn.

### 8.6 Tool timing

OpenCode tool parts provide `time.created`, `time.ran`, and `time.completed`, plus state and `executed`.

| Metric | Definition |
|---|---|
| Tool queue time | `ran - created` when both are valid. |
| Tool run time | `completed - ran` when both are valid. |
| Tool status | `completed`, `error`, `running`, or `streaming`; unexecuted calls are tracked separately. |
| Tool success rate | `completed / (completed + error)`; excludes unfinished and unexecuted calls. |
| Tool duration p50/p95 | Nearest-rank percentile of valid run durations per tool name; unavailable when there are zero valid durations. |

Within one assistant step, merge overlapping tool-run intervals before calculating **tool occupied time**. Sum those per-step unions when calculating turn/chat tool occupied time. This avoids counting parallel tools twice.

For the after-stream residual, intersect each valid tool-run interval with `[S, E]` before merging. Tool work outside that interval still counts toward total tool occupied time, but cannot explain after-stream time.

For a step with complete timing:

```text
otherAfterStreamMs = max(0, afterStreamMs - afterStreamToolOccupiedMs)
```

`afterStreamToolOccupiedMs` is the union of tool-run intervals clipped to `[S, E]`.

This is a derived residual, not an exact permission-wait measurement. It is unavailable if any executed tool with missing/invalid timing could overlap `[S, E]`. Do not subtract a partial tool union and present the result as complete.

Tool inputs, outputs, metadata, file paths, command text, and error messages MUST NOT be retained. Store only tool ID, name, status, execution flag, timestamps, and compact error classification.

### 8.7 Retries and failures

**Retries**

- Live `session.retry.scheduled` events are stored by event ID, with a semantic fallback key of `(source, session, assistant message, attempt, scheduledAt)`.
- An assistant message's `retry` object is a historical fallback for the retry it describes. Deduplicate it against a matching live event.
- Do not infer multiple historical retries from one `retry` object.
- The UI MUST say **Retries since live capture began; earlier retries may be missing** unless complete event coverage is proven.

**Failures**

Track separate counters:

- failed assistant steps;
- failed executions;
- failed tool calls;
- interruptions.

A failed assistant step is a unique assistant message with an error/error finish or a matching `session.step.failed` event. Deduplicate multiple signals for the same message. A failed execution is a unique `session.execution.failed` event/outcome. Do not add step and execution failures into one ambiguous total.

```text
assistantStepFailureRate = failedAssistantSteps
                         / (completedAssistantSteps + failedAssistantSteps)
```

Exclude interrupted steps from the failure-rate denominator and show interruptions separately. Store only structured error `type` and HTTP `status` when present, never `message` or response body.

### 8.8 Cost

- Use OpenCode's recorded numeric `cost`; do not calculate a replacement price from a model catalog.
- OpenCode's value may be provider-reported or a catalog fallback. The API does not expose reliable provenance for every message.
- Every cost display MUST carry the label **Recorded cost** and the explanation **Provider-reported or catalog estimate; not invoice truth**.
- Explicit recorded zero is displayed as zero. Missing cost is unavailable, not zero.
- **Assistant recorded cost** is attributable to an assistant step, agent, and model.
- **Session recorded total** is the cumulative `Session.Info.cost`/`tokens` accounting for one session, including usage not represented by assistant steps. Persist each observation with its observation time.
- **Compaction recorded cost** is derived from compaction messages and kept separate from assistant attribution.
- Session cumulative and compaction values are reconciliation sources. Do not allocate their difference to an agent/model without evidence.
- Title-generation and one-off generation auxiliary attribution is unavailable in the MVP because OpenCode 2.3.2 does not publicly expose `session.usage.recorded` on `/api/event`.
- Subscription/free-plan usage can have a recorded cost of zero without being free in economic terms.

### 8.9 Coverage and unavailable values

Every aggregate DTO uses this shape conceptually:

```ts
type Coverage = {
  known: number;       // records contributing a valid value
  total: number;       // eligible records in the selected scope
  complete: boolean;   // known === total and source history is complete
};

type Measure<T> = {
  value: T | null;
  coverage: Coverage;
};
```

Rules:

- `null` means unavailable; render `—`, never `0`.
- `complete: false` requires a **Partial** indicator and an explanation tooltip.
- History completeness is separate from metric validity: a complete history can still lack TTFT because timestamps were not recorded.
- A ratio's coverage counts steps with valid numerator and denominator, not just steps with any data.

## 9. Data sources and permission model

### 9.1 Allowed OpenCode reads

| Route | Use | Requirement |
|---|---|---|
| `GET /api/session` | Root/recent session lists, parent-filtered descendant discovery, pagination. | Required. |
| `GET /api/session/:id/message` | Paginated message history and turn boundaries. | Required. |
| `GET /api/event` | One filtered SSE subscription for coarse live events. | Required. |
| `GET /api/session/:id` | Resolve one selected session/root, refresh metadata, and read cumulative `cost`/`tokens`. | Required for cumulative accounting. |
| `GET /api/session/:id/message/:messageID` | Fetch one completed assistant step after an event. | Recommended optimization. |
| `GET /api/session/active` | Prioritize active sessions after reconnect. | Recommended optimization. |
| `GET /api/project` | Source fingerprint and project labels/IDs without directory-scoped reads. | Optional. |

Use query filters and cursors exactly as the OpenCode 2.3.2 API defines them. Pagination is directional and stateful:

- **Root session list:** start with `GET /api/session?parentID=null&order=desc&limit=100`; continue with `parentID=null&cursor.next&limit=100`, **without `order`**.
- **Descendant list:** start with `GET /api/session?parentID=<sessionID>&order=desc&limit=100`; continue with `parentID=<sessionID>&cursor.next&limit=100`, **without `order`**. The `parentID` filter is preserved on every continuation page.
- **Descending messages (full backfill):** start with `GET /api/session/<sessionID>/message?order=desc&limit=50`; continue with `cursor.next&limit=50`, **without `order`**, until `next` is absent. **`cursor.previous` moves reverse toward newer messages and MUST NOT be used for backfill.**
- **Ascending messages:** start with `GET /api/session/<sessionID>/message?order=asc&limit=50`; continue with `cursor.next&limit=50`, **without `order`**. Ascending chains advance toward newer messages.
- **Never combine an opaque cursor with `order`** — the floor host answers HTTP 400 for both `next` and `previous`, in both `desc` and `asc` chains. Persist the **initial order, direction, limit, filters, and cursor** as one chain so continuations are reproducible after restart.
- **Limit is not assumed sticky.** Each continuation MUST send `cursor.next&limit=N` and the spike MUST prove the returned page size; if the host ignores `limit` on cursor-only requests, use the actual page size and revise page-size/degradation claims accordingly.
- `type` is a single-value filter, not an array. For unified turn boundaries, omit `type` and filter locally. Alternatively, run separate assistant/user chains with independent cursors; never mix their pages.
- Initial panel step pages contain 20–50 rows and use the service's own opaque cursor.

The service MUST NOT call any other OpenCode route. In particular, no writes, prompts, configuration, plugin RPC, `/api/info`, `/openapi.json`, `/api/agent`, `/api/model`, directory-scoped filesystem/MCP routes, or Console endpoints through the `opencode` grant.

### 9.2 Service authentication and environment

The service MUST:

- bind only to `127.0.0.1` on `OPENCHAMBER_SERVICE_PORT`;
- require `Authorization: Bearer <OPENCHAMBER_SERVICE_TOKEN>` on every inbound route, including `/health`;
- create its OpenCode client from `OPENCHAMBER_OPENCODE_URL` and the same service token;
- use `OPENCHAMBER_HOST_CALLBACK_URL` only for `createServiceHost(...).emit(...)`;
- validate both host-provided destinations as loopback URLs and refuse redirects;
- store its database only under `OPENCHAMBER_SERVICE_DATA_DIR`;
- never pass the URL, token, or upstream credentials to the panel;
- never log credentials, authorization headers, full URLs with secrets, request bodies, or response bodies;
- stop cleanly on SIGTERM and close the event stream/database.

The panel reaches the service only through `host.serviceRequest`. It never connects to the service port directly.

### 9.3 Event filter

The subscriber requests only event types needed for state, reconciliation, and compact metrics. The intended set is:

- `session.created`, `session.deleted`, `session.archived`, `session.unarchived`, `session.agent.selected`, `session.model.selected`;
- `session.execution.started`, `session.execution.succeeded`, `session.execution.failed`, `session.execution.interrupted`;
- `session.step.started`, `session.step.first-token`, `session.step.streamed`, `session.step.ended`, `session.step.failed`;
- `session.tool.called`, `session.tool.success`, `session.tool.failed`;
- `session.retry.scheduled`;
- `session.compaction.ended` for message-derived compaction usage;
- `session.usage.updated`;
- `session.status`, `session.idle` for recovery and active-state reconciliation.

OpenCode 2.3.2 does not expose `session.usage.recorded` as a public live event. The service MUST NOT request it. `session.usage.updated` triggers a debounced `Session.Info` refresh; cumulative `Session.Info.cost`/`tokens` is the accounting source. Compaction usage is derived from compaction messages. Title/generate auxiliary attribution remains unavailable.

The initial `server.connected` marker is expected. The service MUST NOT request:

- `session.text.delta`;
- `session.reasoning.delta`;
- `session.tool.input.delta`;
- `session.compaction.delta`;
- `session.tool.progress`;
- an unfiltered event stream.

Coarse tool events can still carry full tool input, output/content, and metadata in memory. For each event, immediately extract only IDs, tool name/status, timestamps, and structured error type/status; discard the event object and all content before queuing or persistence. The dirty queue contains compact identifiers only.

If the floor host rejects the full filter, negotiate down to a minimal lifecycle subset. If filtered streaming is unavailable, run in **history-only/degraded** mode rather than subscribing to everything.

## 10. Persistent data model

Use SQLite with WAL mode in `OPENCHAMBER_SERVICE_DATA_DIR/metrics.sqlite3`. The implementation MUST NOT require a native module build after installation. The preferred choice is the host Node runtime's built-in `node:sqlite`; validate this on all supported hosts.

### 10.1 Logical tables

| Table | Compact fields only |
|---|---|
| `sources` | Local source ID/generation, non-secret fingerprint, stable source-anchor session IDs, first/last seen. |
| `sessions` | Source/session/project/parent IDs, created/updated/archived/deleted, `last_activity_at`, history state, indexed counts, oldest/newest indexed timestamps, live-capture start, cumulative cost/token fields, cumulative observation time, cumulative `costSource`/`costKind`. |
| `turns` | Session/turn IDs, user message ID and timestamp, end message/time, outcome, partial flag. |
| `steps` | Session/message/turn IDs, C/F/S/E, agent/provider/model/variant, token fields, assistant recorded cost (`costSource=assistant_message`, `costKind`), finish, error type/status, retry attempt/time, source-record hash. |
| `compaction_usage` | Session/compaction-message IDs, timestamp, token fields, recorded cost (`costSource=compaction_message`, `costKind`), observation/source hash. |
| `tools` | Session/message/tool IDs, tool name, created/ran/completed, status, executed, error type/status. |
| `retry_events` | Dedupe key/event ID, session/message IDs, attempt, scheduled time, error type/status. |
| `execution_events` | Event ID, session ID, event kind, timestamp, outcome/reason, error type/status. |
| `sync_state` | Source generation, session ID, paging direction/cursor/filter chain, history completeness, last attempt/error class, updated time. |
| `meta` | Schema version, settings, source mapping/generation, aggregate invalidation version. |

Cumulative session observations are snapshots, not additive events. Replace the prior snapshot for a session and retain `observed_at` so stale accounting is visible. `last_activity_at` is the maximum timestamp from user messages, assistant steps, and execution activity; it is not `Session.Info.time.updated`.

Do not store session titles by default. They can contain prompt text. The current panel may display the title supplied by `host.onReady`; historical rows use a short session ID and timestamp unless the user explicitly opts into remembering titles in a future version.

### 10.2 Idempotency and migrations

- Primary keys include source ID and OpenCode session/message/event IDs.
- Upserts compare a hash of the **extracted metric fields**, not raw content.
- Event ingestion is at-least-once safe; duplicate events cannot double-count.
- Schema migrations run in a transaction and preserve existing compact records.
- A corrupt or unsupported database puts the service in a visible failed state. It MUST NOT silently delete and recreate user data.
- Aggregate queries read SQLite; in-memory caches are bounded LRU caches and can always be rebuilt.

### 10.3 Retention and deletion

- Default retention: 90 days, configurable to 7, 30, 90 days, or forever.
- Retention is based on persisted `last_activity_at`, updated from user/assistant/execution activity. Do not use `Session.Info.time.updated`, archival changes, or polling observations as activity. Deleted-session metrics follow the same policy unless the user clears them.
- **Clear metric data** requires an explicit confirmation in the panel and deletes rows, checkpoints WAL, and resets sync state.
- Uninstall removes the host-managed service data directory.
- Secure erasure of SSD/flash storage cannot be guaranteed; document this rather than promising it.

## 11. Live and history behavior

### 11.1 Startup

Local readiness and upstream capture are separate phases:

1. Validate required environment, service-token presence, data-directory path, and loopback forms of `OPENCHAMBER_OPENCODE_URL` and `OPENCHAMBER_HOST_CALLBACK_URL`.
2. Open/migrate the local SQLite database and load settings. A local validation/storage failure prevents readiness.
3. Bind the authenticated loopback API and make `/health` return HTTP 200 within **15 seconds**. `/health` MUST NOT perform upstream reads or start SSE.
4. After local readiness, asynchronously resolve/create the source namespace.
5. Start the filtered event stream for that source generation, then read the first recent session page and active sessions. Buffer/coalesce compact events during this initial resync.
6. Enter **Resolving source** → **Catching up** → **Live** after the first generation-checked batch commits.
6. Expose local readiness separately from capture state in `/v1/status`.
7. Do not backfill messages for every session.

### 11.2 Source identity and generation safety

OpenCode session IDs are expected to be globally unique, but source switching is not atomic. Old requests can complete after a new source has been selected.

- Persist stable source-anchor session IDs, preferably oldest stable IDs rather than a volatile newest-tail sample, plus project IDs where available.
- Reuse the source when the anchor fingerprint matches after a service restart.
- Create a new source namespace when the fingerprint clearly changes. Never aggregate two source namespaces into one chat total.
- Maintain a monotonically increasing **source-generation token**. Capture it at the start of every source resolution, backfill page/batch, reconnect batch, and live event batch.
- After every upstream await and immediately before any database write or panel emit, compare the captured generation with the current generation.
- If it changed, discard the **entire batch**; do not commit a prefix, update coverage, or emit stale aggregates.
- If identity is ambiguous, retain records under separate sources and show **Source changed; historical data kept separate** rather than merging.

### 11.3 Live step flow

1. `session.step.started` creates an ephemeral live-step row with agent/model/start time.
2. `session.step.first-token` updates provisional TTFT from observed event/message timing. Label it provisional.
3. `session.step.streamed` marks streaming complete. Do not display a fabricated TPS.
4. `session.step.ended` or `session.step.failed` queues one assistant-message read, keyed by `assistantMessageID`.
5. The final message supplies authoritative C/F/S/E, tokens, assistant cost, finish/error, and tool states. Upsert the compact step, tools, and `last_activity_at` in one generation-checked transaction.
6. `session.usage.updated`, `session.compaction.ended`, or execution completion schedules a debounced reconciliation: refresh `Session.Info` and, for compaction, read the newest message tail. Replace the cumulative cost/token snapshot and `observed_at`; extract compaction usage from its message; never add event payloads to prior cumulative values.
7. Recompute affected summaries and emit at most one throttled update per second.
8. If the message read fails but the step event contains tokens/cost, store those known values with timing unavailable and retry the read later.

Tool events update ephemeral live state only. Immediately extract the allowlisted compact fields and discard the event object, including any input/content/metadata. Final tool timing comes from the assistant message, avoiding one upstream read per tool event.

### 11.4 Dirty queue and UI throttling

- Coalesce dirty flags by session; never queue one job per event.
- Prioritize active/watched sessions and completed-step reads.
- Bound the queue. If it overflows, mark affected sessions **resync required** instead of dropping data silently.
- Persist in batches, not once per streamed chunk or tool event. Check source generation before committing each whole batch.
- Service-to-panel `metrics.updated` events use `createServiceHost({ env: process.env }).emit(...)` through `OPENCHAMBER_HOST_CALLBACK_URL`. Payloads contain only session/root ID and aggregate version. The panel receives them through `host.onServiceEvent`.
- Keep the per-root throttle at one update per second and add global coalescing below **30 service events/s** and **256,000 serialized characters/s**. Drop intermediate hints when limits are reached; never drop metric data.
- Panel requests are the source of truth; service events are hints to refresh.

### 11.5 Lazy history backfill

For the selected session and scope:

1. Resolve scope: `own` uses that session; `tree` follows `parentID` to the highest reachable root and includes that root plus descendants.
2. Ensure the selected session and ancestors are known using directional session reads; for tree scope, also discover all descendants.
3. Show the cached selected-session summary immediately.
4. Backfill the target session's newest message page — the selected session for `own`, the resolved root for `tree` — with `order=desc&limit=50`, then follow `cursor.next&limit=50` (never `order`) until `next` is absent. Never use `cursor.previous` for backfill; it walks reverse toward newer messages. Never combine cursor and order.
5. Process pages newest-first into compact records. Recompute turn boundaries as older user messages arrive and update `last_activity_at` from user/assistant activity.
6. Continue automatically in the background with visible progress and a pause/cancel control.
7. For tree scope, after the root, backfill descendants one at a time, active children first.
8. Capture the source generation for each page/batch and discard the whole batch if it changes before commit.
9. Resume from stored cursor chains after restart.
10. After cursors are exhausted, reconcile the newest tail again and re-run descendant discovery. Only mark history complete if the generation is still current, the final tail is stable, all descendants are reconciled, and no dirty work remains.

A selected chat's total is **partial** until every discovered session in scope is complete. The panel MUST show indexed progress, not a progress percentage pretending the total is known.

### 11.6 Transport limits and incomplete reads

On the 2.7.3 guest transport, each transfer is limited to **8,000,000 bytes** and upstream inactivity is limited to **20 seconds**. The response cap is cumulative for a long-lived SSE transfer, so `/api/event` will eventually terminate even while healthy and must reconnect.

For message reads:

- Distinguish an upstream HTTP 413 from host termination at the 8,000,000-byte cap, a 20-second inactivity timeout, redirect refusal, and an ended/failed stream.
- Reduce message page size from 50 to 10, then 1, after a size-related failure.
- If a single message still cannot be read, retain event-derived token/cost/status when available, mark timing/tool detail unavailable, and mark history partial.
- Never log or persist the rejected body.
- Never claim complete history after a capped/failed read.
- Any SSE cap/timeout/end marks a possible event gap and triggers reconnect/resync.

### 11.7 Reconnect and missed events

OpenCode event subscriptions are live-only and do not replay. On a reconnect `server.connected` marker, stream end, service restart, or host runtime change:

1. Increment/invalidate the affected source generation, abort stale reads and ephemeral live state, and discard any batch whose generation no longer matches.
2. Enter **Reconnecting**, then **Catching up**.
3. Reconnect with exponential backoff and jitter: 1s, 2s, 4s, 8s, then 30s maximum.
4. Read active sessions and the first recent root-session page.
5. Refresh watched sessions and dirty sessions from directional message/single-message reads.
6. Upsert idempotently and recompute coverage only after a generation check.
7. After a reconnect or restart, mark an event gap even if the data appears unchanged; historical retry/event counts may be incomplete.
8. Return to **Live** only after the stream is established and the first resync batch commits.

There is no aggressive polling. A panel request opens or renews a **10-minute watch lease** for that session/root. While the lease is active, run one safety reconciliation at most every 60 seconds for busy watched sessions regardless of panel visibility. When the lease expires, stop the safety reconciliation; normal event-driven capture continues.

## 12. Cost semantics and reconciliation

### 12.1 Accounting sources and totals

`costSource` is one of:

- `assistant_message` — attributable to an assistant step, agent, and model;
- `session_cumulative` — cumulative `Session.Info.cost`/`tokens` for one session at `observed_at`;
- `compaction_message` — usage derived from a compaction message, not assistant-agent attributable.

All retain `costKind: "reported_or_estimated"`.

For a selected scope:

1. **Own-session headline:** prefer the latest `session_cumulative` cost/token snapshot. Show its `observed_at`; if it predates the newest indexed activity, label it stale and schedule a refresh.
2. **Tree headline:** sum the latest cumulative snapshots of disjoint sessions in the root tree. Report coverage as sessions with known snapshots / discovered sessions. Never add a parent snapshot to descendants until the 2.3.2 spike confirms `Session.Info.cost`/`tokens` is per-session rather than subtree-inclusive.
3. If cumulative snapshots are unavailable, show assistant-recorded plus compaction-recorded subtotals as **Indexed recorded cost**, explicitly partial. Do not call them session totals.
4. Compare assistant-step and compaction sums with the session cumulative snapshot. The difference is **Unattributed cumulative remainder**; do not assign it to title/generate or any model/agent.
5. Model/agent breakdowns use `assistant_message` only. Compaction appears in a separate row/section.
6. Show a discrepancy warning when comparable totals differ by more than the greater of `$0.01` or 1% of the session cumulative total.
7. Never create synthetic per-model allocations to force totals to match.

### 12.2 Display rules

- Use USD formatting consistent with OpenChamber.
- Show up to four decimal places for costs below `$1`; avoid rounding small recorded costs to `$0.00`.
- Headline label: **Session recorded total** for `session_cumulative`; tree sums say **Sum of session recorded totals**.
- Cost tooltip/footnote: **Recorded by OpenCode; provider-reported or catalog estimate. Not invoice truth.**
- A zero recorded cost is labeled **Recorded $0.00**, with the same caveat.
- Export/DTO fields include `costUsd`, `costSource`, `costKind: "reported_or_estimated"`, and `observedAt` for cumulative values.

### 12.3 Optional 2.8+ host cumulative fields

OpenChamber 2.8+ can expose cumulative `ctx.session.tokens`:

```text
prompt = input + cacheRead + cacheWrite
output, reasoning, cacheRead, cacheWrite, cacheHitPercent
```

Use these only as a cross-check for the host-selected session:

- Label **OpenChamber cumulative**.
- Do not add them to message-derived totals.
- Do not use them for subagent or historical rollups.
- Show a mismatch badge if they differ from a complete message-derived total.
- Absence on 2.7.3 is not an error.

## 13. Service API contract

All routes below are internal to the extension and require the service bearer token. Responses are JSON and should stay below 64 KiB per page. Long work returns a job ID rather than holding a request open.

`sessionId` identifies any session. `scope=own` means exactly that session. `scope=tree` resolves its highest reachable root and includes that root plus all descendants. This rule applies to summary, steps, breakdowns, and backfill routes.

| Method and path | Behavior |
|---|---|
| `GET /health` | Local-only `{ ok: true, version }`; available within 15 seconds after env/auth/SQLite validation, before upstream work. |
| `GET /v1/status` | Separate local readiness and capture state, source generation/changed flag, queue depth, watch leases, last event/resync times, capabilities. |
| `GET /v1/sessions?limit=&cursor=` | Recent `parentID=null` roots plus locally known orphan sessions in the current source; compact IDs, timestamps, project ID, own/tree coverage. |
| `GET /v1/session/:sessionId?scope=own\|tree` | Cached summary, coverage, bounded tree membership, latest steps, aggregate version. |
| `GET /v1/session/:sessionId/steps?limit=&cursor=&scope=` | Paginated compact step rows. |
| `GET /v1/session/:sessionId/breakdowns?limit=&cursor=&scope=` | Cursor-paged agent/model/tool/retry/failure aggregates. |
| `GET /v1/session/:sessionId/tree?limit=&cursor=&scope=tree` | Cursor-paged compact tree rows with own/tree-inclusive totals. |
| `POST /v1/session/:sessionId/backfill` | Start/resume lazy backfill; body `{ scope, mode: "recent" \| "full" }`; returns `202` and job ID. |
| `POST /v1/session/:sessionId/backfill/cancel` | Stop future pages for that session/scope; committed data remains. |
| `GET /v1/jobs/:id` | Progress state, current session, pages committed, partial/error state. |
| `GET /v1/settings` / `POST /v1/settings` | Read/update local retention, archived inclusion, and backfill limits. |
| `POST /v1/data/clear` | Clear compact metrics after a confirmation token supplied by the panel. |

Breakdown and tree responses are always bounded and cursor-paged. Defaults are 20 groups/100 tree nodes, with hard maxima of 50/200 per response. Return `nextCursor` and `overflowCount`; the panel provides **Load more**. Summary responses include only a bounded latest-step list.

Panel-facing error shape:

```json
{
  "ok": false,
  "error": {
    "code": "SOURCE_UNAVAILABLE",
    "message": "OpenCode is temporarily unavailable.",
    "retryable": true
  }
}
```

Error messages shown to users MUST be written by the extension and contain no upstream body, transcript, credential, or raw provider error.

## 14. UX and panel layout

### 14.1 Visual consistency

- Call `applyHostReady(ctx, document.documentElement)` on every ready snapshot.
- Mount controls once; update them on later snapshots.
- Use `@openchamber/sdk/ui` buttons, tabs, selects, lists, badges, banners, spinners, and separators.
- Use host theme colors, fonts, radii, and chart tokens. Do not hardcode light/dark palettes.
- Use simple CSS bar compositions where the UI kit has no chart; no chart dependency.
- Match the built-in Usage/telemetry feel: compact stat tiles, muted micro-labels, tabular numerals, restrained borders, collapsible sections, and definition tooltips.
- Do not copy OpenChamber internal components or rely on private CSS classes.

### 14.2 Rail panel

At approximately 360 px wide, top to bottom:

1. **Header:** `AI Metrics`, chat title or short ID, overflow menu.
2. **Scope control:** `This session` / `Chat + subagents`.
3. **Status line:** Live, Catching up, Partial history, Offline, or Permission required; last update time.
4. **Four summary tiles:**
   - Session recorded total (or **Sum of session recorded totals** for tree scope);
   - Total tokens (session cumulative);
   - Avg TTFT;
   - Avg generated TPS.
5. **Time composition:** Stream vs After stream cumulative step time, with tool occupied time shown separately beneath it.
6. **Token composition:** assistant-step-attributed uncached input, output + reasoning, cache read, and cache write; cache hit rate and coverage. If the headline uses session cumulative totals, label this composition as step-attributed and show compaction/unattributed remainder separately.
7. **Collapsible sections:**
   - Steps;
   - Agents / Models;
   - Subagents;
   - Tools;
   - Retries & failures.
8. **Footer actions:** Refresh, backfill progress/pause, settings, privacy details.

### 14.3 Steps section

Paginated compact rows/cards show:

- relative time or step number;
- agent and model (variant if present);
- TTFT, generated TPS, stream time, after-stream time;
- input/output/reasoning/cache token summary;
- recorded assistant cost (`costSource=assistant_message`);
- status: completed, failed, interrupted, or timing unavailable.

A row expands to formula definitions and coverage, not message content.

### 14.4 Agents and models

Tabs share the same table. Token and cost values are assistant-step-attributed; session cumulative and compaction accounting are shown separately.

- name/ID and Unknown bucket;
- steps;
- generated and total tokens;
- recorded cost;
- average TTFT;
- generated TPS;
- share bar;
- partial coverage marker.

Sort by cost, tokens, steps, or latency. Model identity is `providerID/model.id#variant`, normalized from `Model.Ref { id, providerID, variant? }`; agent identity is the recorded agent ID. Breakdowns are cursor-paged with top groups first and an overflow count; **Load more** fetches the next page.

### 14.5 Subagents

Tree rows show:

- session short ID and recorded agent;
- own vs tree-inclusive tokens/cost;
- history state;
- active/failed/interrupted state;
- depth and orphan/cycle marker.

Selecting a row changes analytics scope only. It does not open or mutate the OpenCode session.

### 14.6 Tools

Table columns:

- tool name;
- calls and executed count;
- completed/failed/unfinished;
- success rate;
- p50/p95 run time;
- cumulative run time and per-step union total where meaningful.

Never show command text, file paths, input, output, or raw error text.

### 14.7 Retries and failures

Show separate counters for retries, failed steps, failed executions, failed tools, and interruptions. Event rows show time, kind, agent/model if known, attempt, and structured error type/status only.

Persistent notice:

> Retries are complete only for the period observed live. Earlier retries may be missing.

### 14.8 Full-page view

The full-page view uses the same data and components with wider tables and more rows. It adds:

- root-chat selector;
- history coverage/progress;
- source-instance changed notice;
- backfill controls;
- retention/privacy settings;
- formula glossary.

It remains scoped to one selected session or its resolved root tree; it is not a global dashboard.

### 14.9 Empty, loading, stale, and error states

- **No session:** explain that the panel follows the open chat or recent-chat picker.
- **No metrics yet:** offer **Load chat metrics**; do not show zero-valued analytics.
- **Cached while refreshing:** retain cached values, show stale/updating state.
- **Partial:** banner with indexed scope and **Continue backfill**.
- **Offline:** retain last snapshot and show last successful update.
- **Permission required:** explain how to re-enable/approve the extension; no retry loop.
- **Service failed:** show Retry once; preserve local data.
- **Unknown measurements:** em dash with a definition tooltip.

### 14.10 Accessibility and responsiveness

- All controls keyboard accessible with visible focus.
- Status is not communicated by color alone.
- Bars have text values and accessible labels.
- Use `aria-live="polite"` for capture-state changes, not every metric update.
- Support 360 px width, wrapping labels, and coarse-pointer sizing from the UI kit.
- Respect reduced-motion preferences.
- Avoid layout shift when live values change.

## 15. Performance budget

### 15.1 Model impact

- No plugin or provider hook.
- No delta subscriptions.
- No writes or prompts to OpenCode.
- At most one completed-assistant-message read per step; no per-token or per-tool upstream read.
- Normal live operation targets no meaningful model TPS impact. Median generated TPS within ±3% of the extension-disabled baseline and TTFT p95 no more than 5% worse are measurement targets until a reproducible benchmark protocol exists.
- Release gates rely on the architectural guarantees above plus the CPU/RSS and response-latency budgets below. Benchmark results are recorded and investigated, but are not a hard gate before the protocol is agreed.

### 15.2 Service resource targets

| Scenario | Budget |
|---|---|
| Idle steady state | Typically <0.2% of one CPU core; RSS ≤64 MiB. |
| Normal live chat, 5-minute sample | Average <1% of one CPU core; RSS ≤64 MiB. |
| Active backfill | Average <10% of one CPU core; yield when sustained CPU exceeds budget. |
| Panel response, cached | p95 ≤250 ms. |
| Panel response, cold selected chat | p95 ≤1 s after metadata is known. |
| Event-to-final-step UI update | p95 ≤2 s after `session.step.ended`, excluding upstream failure. |
| UI refresh hints | ≤1 per second per watched root; globally <30 service events/s and <256,000 serialized chars/s. |

### 15.3 Implementation tactics

- Message pages of 50, session pages of 100, and at most two concurrent upstream reads.
- One backfill worker; active sessions have priority.
- Yield at least 100 ms between background pages.
- Batch 100–500 compact upserts per transaction where practical.
- WAL mode, bounded cache, and idle checkpoints.
- No `fsync` per event.
- Bounded dirty queue and LRU aggregate cache.
- No full transcript retained in memory after extraction.
- Panel renders at most 20–50 step rows per page.
- Debounce panel refresh hints and cancel superseded requests by request generation.

## 16. Security and privacy

### 16.1 Trust model

The `opencode` service grant can read full message and tool content. The local service also runs with the user's full OS access; manifest `exec`/`sockets` declarations are not a sandbox. Installation copy MUST make this clear and request no broader OpenChamber capabilities than necessary.

### 16.2 Data minimization allowlist

Persist only:

- opaque session/project/parent/message/tool/event IDs;
- timestamps needed for metrics and ordering;
- agent/provider/model/variant identifiers;
- numeric token/cost fields;
- tool name and status/timing;
- structured error type and HTTP status;
- coverage, cursor, and sync state;
- local settings and non-secret source fingerprints.

Never persist:

- user or assistant text;
- reasoning;
- tool input/output/content/metadata;
- prompts, attachments, file paths, command text, or diffs;
- raw event payloads;
- raw provider errors or response bodies;
- credentials, cookies, authorization headers, or service tokens;
- session titles by default.

Coarse `session.tool.*` events may carry full input/content/metadata even though delta events are excluded. Handlers MUST immediately extract the allowlisted metric fields, discard the event object and all content, and place only compact identifiers/status in any queue. This applies to `session.tool.called`, `session.tool.success`, and `session.tool.failed`.

### 16.3 Network and storage

- The only allowed destinations are the two host-provided loopback URLs: `OPENCHAMBER_OPENCODE_URL` for reads and `OPENCHAMBER_HOST_CALLBACK_URL` for `createServiceHost.emit`. No other destination is permitted.
- Validate both URLs as loopback, disable redirects, and set request timeouts. The 2.7.3 upstream transport allows 8,000,000 bytes per transfer and 20 seconds of inactivity.
- No outbound Internet, analytics, or update beacon from the service.
- Database and logs live in the extension's host-managed data directory with OS-user permissions.
- Data is not encrypted at rest by default; document this.
- Use parameterized SQL and encode IDs used in URL paths.
- Treat IDs, agent/model names, tool names, and host-provided titles as untrusted text when rendering.
- Debug logging is off by default and must be redacted even when enabled.

### 16.4 Privacy UI

Settings MUST state:

> This extension reads OpenCode messages to compute metrics, but stores only numeric measurements and identifiers. It never stores conversation or tool content. The local service has access to content while processing it.

Provide retention selection and **Clear metric data** in the full-page view.

## 17. Error handling and reconnect behavior

| Condition | Required behavior |
|---|---|
| Service not approved / token revoked | `Permission required`; stop OpenCode reads; no automatic retry storm. |
| Local env/auth/SQLite validation failure | Do not report `/health` ready; show local startup failure. No upstream reads/SSE. |
| 401/403 from OpenCode | Mark authorization unavailable; retain data; ask user to re-enable/reconnect. |
| 404 session/message | Tombstone or mark missing; do not erase prior metrics. |
| 400 invalid cursor/filter | Invalidate only that directional sync chain; restart that session's page walk. Degrade event filter if necessary. |
| Upstream HTTP 413 | Treat as source size rejection; reduce page size, then mark partial. |
| Host 8,000,000-byte transfer termination | Treat as host cap, not upstream 413; reduce page size or reconnect SSE; mark partial/event gap as applicable. |
| 20-second upstream inactivity timeout | Abort the read/stream, mark a possible event gap for SSE, and reconnect with backoff. |
| Redirect response | Refuse the redirect; mark the request failed without retrying the target. |
| 429 | Respect `Retry-After`; capped exponential backoff with jitter. |
| 5xx/network failure | Bounded retry; show Offline/Retrying; preserve cached data. |
| Event stream ends or reaches cumulative cap | Normal reconnect/resync path; increment event-gap count. |
| Host switches OpenCode | Increment source generation, abort old stream/reads, discard stale batches, resolve new source, keep old data separate. |
| Service crash/restart | Open existing DB, resume cursors, resync active/watched sessions, mark a gap. |
| Panel closed | Service continues live capture because of `keepRunning`; no UI work. |
| Database migration failure | Visible failed state; preserve file; no silent reset. |
| One session fails | Other sessions and cached summaries continue; per-session error badge. |

Capture state machine:

```text
starting_local → ready_local → resolving_source → catching_up → live
                      │              │              └→ reconnecting → catching_up
                      │              └→ degraded/history_only
                      └→ failed
live → permission_required | failed | reconnecting
```

`offline` is a panel-facing description of unavailable upstream access, not proof that all stored data is invalid.

## 18. Optional Console reconciliation — post-MVP only

Console synchronization is explicitly out of the MVP. It may be designed later only if a safe, supported path is identified.

Known options:

- Internal `/console/api/request-logs` may include session ID, gateway TTFT, and timing, but requires Console session cookies plus `x-org-id`, has roughly 30-day retention, and is not a clean supported extension API.
- Official `/console/api/v2/usage/export` provides daily aggregates only. It cannot reliably attribute cost/tokens to a chat, model, agent, or subagent.

Future requirements:

1. Default off and separate user consent.
2. Fixed HTTPS origin; no arbitrary Console URL.
3. Supported authentication through a host integration or explicitly stored secret. Never scrape cookies or bypass browser auth.
4. Read-only, schema-validated, rate-limited requests.
5. Store only compact external measurements and match identifiers; never transcripts.
6. Keep sources distinct: `opencode_recorded`, `console_reported`, and `console_daily_aggregate`.
7. Show matched, unmatched, and ambiguous counts plus variance. Never silently overwrite local values.
8. Daily aggregates may appear only as an account/day footnote, never as fabricated per-chat allocations.
9. If no safe supported path exists, omit the feature.

## 19. Acceptance criteria

### AC-01 — Installation and permissions

- The package installs on OpenChamber 2.7.3+ with `apiVersion: 1` and `engines.openchamber: ">=2.7.3"`.
- Approval requests the local service and OpenCode read access, with no plugin or extra write/session/file capabilities.
- The panel opens through `connectHost`; after env/auth/SQLite validation, authenticated `/health` succeeds within 15 seconds without upstream reads or SSE.
- Local readiness and source/capture readiness are reported separately.
- The package also installs on 2.8+ without changing the data model.

### AC-02 — Exact metric formulas

Using the golden step in section 20.1:

- TTFT is 500 ms.
- Stream time is 2,000 ms.
- Generated TPS is 250; visible TPS is 200.
- After-stream time is 1,500 ms.
- Prompt/total tokens are 1,400/1,900.
- Cache hit rate is 21.4286%.
- Tool occupied time is 700 ms and other after-stream time is 800 ms.
- Tool p50/p95 are unavailable with zero valid durations; after-stream residual is unavailable when an executed tool with invalid timing could overlap the window.

Invalid/missing timestamps yield unavailable metrics, never negative or infinite values. Aggregate TPS tests include a partial cohort and assert numerator, denominator, and coverage use the same steps.

### AC-03 — Session/subagent attribution

- A root with two children and one grandchild produces own and tree totals with each step counted once.
- Per-step model/agent attribution survives later session model/agent changes.
- Orphans, cycles, forks, archived filtering, and deleted sessions follow section 6.
- `session.archived`/`session.unarchived` update scope; deleting a root tombstones all known descendants without deleting metrics.
- Parallel subagent durations are not presented as summed wall-clock time.

### AC-04 — Live behavior without delta overhead

- The event request excludes all text/reasoning/tool-input/compaction delta types and excludes `session.usage.recorded`.
- `session.archived` and `session.unarchived` are included.
- Coarse tool event content is extracted and discarded immediately; only compact fields enter queues/storage.
- A completed step produces final metrics after one message fetch, not one fetch per token/tool event.
- Provisional live state never displays a made-up token-by-token TPS.
- Duplicate step/tool/retry events do not double-count.
- Per-root and global service-event throttling stay below host limits.

### AC-05 — History behavior

- A long chat shows cached/recent metrics before full backfill completes.
- Backfill starts with message `order=desc`, follows `cursor.next&limit=N` without `order` until `next` is absent, never uses `cursor.previous` for backfill, and never combines cursor with order. Ascending chains use `order=asc` then `cursor.next&limit=N` without `order`.
- Backfill resumes independent cursor chains after restart and can be paused/cancelled.
- Source-generation changes discard whole in-flight batches.
- Tree history becomes complete only after final-tail and descendant reconciliation.
- Partial history is visibly labeled; unavailable values are not zero.
- Upstream 413, host 8,000,000-byte termination, 20-second inactivity, and redirect refusal degrade to partial state without crashing or storing content.

### AC-06 — Cost honesty

- All cost surfaces say **Recorded cost** and explain reported/estimated, not invoice truth.
- Missing cost and explicit zero are distinct.
- Own-session cost/token headlines prefer `session_cumulative`; tree headlines sum disjoint session cumulative snapshots with coverage.
- Assistant, compaction, session cumulative, and unattributed remainder values remain separate and are not forced to match.
- `session.usage.recorded` is neither requested nor used.
- No provider catalog or billing request occurs.

### AC-07 — Retry/failure correctness

- Live retries deduplicate by event and semantic key.
- Historical retry coverage is labeled potentially incomplete.
- Failed steps, failed executions, failed tools, and interruptions are separate.
- Raw error messages and response bodies are absent from storage and UI.

### AC-08 — Reconnect and source switching

- Stream disconnect/reconnect produces no duplicate metrics.
- A missed-event interval is shown as a coverage gap and triggers resync.
- Switching OpenCode servers increments source generation, aborts old reads, and discards stale whole batches without blending totals.
- 401/403, 404, 429, 5xx, upstream 413, host transfer-cap termination, 20-second inactivity, redirect refusal, and normal SSE reconnect produce the specified states.

### AC-09 — Privacy

- Database inspection finds only allowlisted compact fields.
- No fixture prompt, assistant text, reasoning, tool input/output/content/metadata, path, raw error, or token appears in SQLite files, WAL, logs, queues, service events, or panel DTOs.
- Coarse tool-event canaries are included, not only message fixtures.
- Clear data removes metric rows and resets sync state.
- The service contacts only the two host-provided loopback destinations and makes no external network request.

### AC-10 — Performance

- Under the section 15 workload, idle/normal live CPU and RSS stay within budget.
- Architectural no-impact guarantees hold: no plugin/delta subscription/write, and at most one completed-message read per step.
- Model TPS/TTFT comparisons are recorded as targets until a reproducible benchmark protocol exists.
- Backfill is directional, bounded, and yields; there is no aggressive polling.
- UI updates are throttled per root and globally, and cached summaries remain responsive.

### AC-11 — UX and accessibility

- Panel and full-page view work at 360 px and desktop widths.
- Theme switching updates colors without remounting/losing selection.
- Loading, empty, partial, stale, offline, permission, and failed states are distinct.
- Keyboard navigation, focus, labels, non-color status, and reduced motion pass review.
- The panel visually matches OpenChamber's UI kit and built-in metrics density.

### AC-12 — Host compatibility

- The floor contract is tested against OpenChamber 2.7.3 with OpenCode 2.3.2; `Model.Ref.id` is normalized and `modelID` is not expected.
- 2.7.3 works without cumulative host token fields.
- 2.8+ cumulative fields are cross-checks only and never double-counted.
- Unsupported optional routes fall back to the required read routes.
- VS Code is documented as unsupported rather than failing silently.

## 20. Test strategy

### 20.1 Golden metric fixture

One assistant step:

```text
C=1000, F=1500, S=3500, E=5000
input=1000, output=400, reasoning=100
cacheRead=300, cacheWrite=100
cost=0.02 USD

tool A: created=3550, ran=3600, completed=4200
tool B: created=3700, ran=3800, completed=4300
```

Expected:

```text
TTFT=500ms
stream=2000ms
afterStream=1500ms
generatedTokens=500
generatedTPS=250
visibleTPS=200
promptTokens=1400
totalTokens=1900
cacheHitRate=300/1400 = 21.428571%
tool union=[3600,4300] = 700ms
otherAfterStream=1500-700 = 800ms
```

A second step:

```text
C=6000, F=6200, S=7000, E=7100
input=500, output=200, reasoning=0
cacheRead=200, cacheWrite=0
cost=0.01 USD
```

Combined expected values:

```text
input=1500, output=600, reasoning=100
cacheRead=500, cacheWrite=100
prompt=2100, generated=700, total=2800
cost=0.03
avgTTFT=(500+200)/2 = 350ms
stream=2800ms
generatedTPS=700/2.8 = 250
visibleTPS=600/2.8 = 214.285714...
afterStream=1600ms
cacheHitRate=500/2100 = 23.809523%
```

### 20.2 Unit tests

Pure tests for:

- every formula and invalid-input branch;
- token/cache/cost missing-vs-zero behavior and cumulative-vs-attributed accounting;
- matched-cohort generated/visible TPS with partial coverage;
- interval union, nearest-rank percentiles, and zero-valid-duration behavior;
- after-stream residual invalidation when executed-tool timing is incomplete;
- weighted TPS and arithmetic TTFT;
- coverage calculation;
- turn grouping with partial first/last turns;
- retry/failure deduplication;
- orphan/cycle/fork/archive/delete-cascade tree handling;
- aggregate invalidation and own-vs-tree rollups;
- source namespace selection and whole-batch generation discard;
- retention from `last_activity_at`, not `Session.Info.time.updated`.

### 20.3 Contract tests

Mock the allowed OpenCode endpoints and verify:

- exact OpenCode 2.3.2 paths, directional query filters, cursor reuse, and page sizes;
- root and parent-filtered descendant `parentID+order=desc` with `cursor.next&limit` and no `order` on continuation; messages `order=desc` with `cursor.next&limit` (older pages) and `order=asc` with `cursor.next&limit` (newer pages); `cursor.previous` is reverse-only, never a backfill cursor; cursor+order returns 400 in every variant; non-sticky `limit` is proven and the actual page size is recorded; terminal cursors and restart continuation are exercised;
- single-value `type` chains and local filtering for unified turns;
- no unlisted route is ever requested;
- no delta event type or `session.usage.recorded` is requested; archive/unarchive and coarse compaction-ended events are present;
- `Model.Ref { id, providerID, variant? }` normalization;
- optional route fallback;
- response-cap, malformed JSON, schema drift, redirect refusal, and 20-second inactivity handling;
- service bearer required on every inbound route;
- only the OpenCode proxy and host callback loopback destinations are allowed.

### 20.4 Service integration tests

Run the service against a fake local OpenCode SSE/HTTP server and a temporary SQLite database:

- authenticated `/health` within 15 seconds before any upstream read or SSE;
- live step from started through final message commit and cumulative session refresh;
- duplicate/out-of-order event delivery;
- directional paginated backfill pause/resume/restart and final-tail reconciliation;
- archive/unarchive updates and root-delete descendant tombstoning;
- stream cut, cumulative SSE cap, and missed-event resync;
- source switch while reads are in flight, with whole-batch discard by generation token;
- 401/403/404/429/500, upstream 413, host transfer-cap termination, 20-second inactivity, and redirect refusal;
- bounded queue, batch persistence, and global/per-root event throttling;
- watch-lease safety reconciliation regardless of panel visibility;
- clear-data and `last_activity_at` retention behavior;
- bounded/cursor-paged breakdown and tree responses;
- database migration forward/backward compatibility where supported.

### 20.5 Panel tests

With a mocked `connectHost`:

- current-session change cancels stale requests;
- cached-while-refreshing behavior;
- scope and breakdown tab state preservation;
- `sessionId` own/tree scope selection and cursor-paged overflow loading;
- partial/unknown/zero rendering;
- theme and repeated `onReady` snapshots;
- settings validation and destructive confirmation;
- 360 px layout, keyboard operation, focus, and accessible names;
- service-event throttling and request generation guards.

### 20.6 Privacy tests

- Seed fixtures with unique canary strings in every forbidden content field, including coarse `session.tool.called/success/failed` event input/content/metadata.
- Exercise live ingestion and full backfill.
- Scan SQLite DB/WAL, logs, dirty queues, service events, and panel DTOs for canaries.
- Assert the database schema/row keys match the allowlist.
- Static-check outbound requests against exactly the two permitted loopback destinations.

### 20.7 Real-host compatibility tests

Manual or automated smoke tests on:

1. OpenChamber 2.7.3 with OpenCode 2.3.2 as the floor contract;
2. OpenChamber 2.8+ with cumulative host token fields;
3. Windows, macOS, and Linux host service runtimes;
4. service restart, OpenCode restart, extension pause/re-enable, and host server switch;
5. a root chat with multiple subagents, a retry, a tool failure, and a deleted child;
6. a very large tool-output message that triggers response-cap degradation.

Record actual manifest acceptance, event filter behavior, memory/CPU, and model TPS/TTFT before/after results.

### 20.8 Performance/load tests

Synthetic datasets:

- 1 root, 25 descendants, 10,000 assistant steps, 50,000 tool calls;
- 1,000 recent sessions for picker/metadata behavior;
- event bursts with repeated tool and lifecycle events;
- repeated reconnects during backfill.

Assert CPU/RSS, p95 panel latency, bounded queues, global/per-root service-event limits, database size growth from compact records only, and no full-transcript memory retention. Record model TPS/TTFT comparisons without treating the target thresholds as release gates until the benchmark protocol is reproducible.

## 21. Implementation sequence for one coding agent

1. **Contract spike:** against an actual OpenChamber 2.7.3 host, verify manifest acceptance, service grant/env, authenticated `/health` within 15 seconds, OpenCode 2.3.2 allowed reads, SSE filter/limits, directional cursors, callback emit, and `node:sqlite`. Stop and revise the spec if a floor assumption fails.
2. **Vertical thin slice:** local service readiness → one session read → one assistant step → cumulative session snapshot → minimal panel summary.
3. **History and tree:** root/descendant discovery, `sessionId` own/tree scopes, directional backfill, source generations/anchors, final-tail reconciliation, archive/delete handling.
4. **Metric completeness:** assistant/session/compaction accounting, matched TPS cohorts, cache/tool timing, retries/failures, coverage, and golden fixtures.
5. **Recovery and privacy:** reconnect/resync, 8 MB/20-second transport behavior, stale-batch discard, watch leases, allowlist extraction, and canary tests.
6. **Full UX:** all panel sections, cursor-paged breakdown/tree overflow, settings, retention/clear controls, accessibility, and theme behavior.
7. **Hardening:** CPU/RSS budgets, 2.8 optional-field guards, cross-platform real-host tests, packaging, and release review.

Do not start Console work, a plugin, global analytics, or transcript features during this sequence.

## 22. Assumptions

**A-01 — Host support.** OpenChamber 2.7.3+ supports extension panels and host-managed services with `provides: ["opencode"]` and `keepRunning: true` together. This is release-blocking and must be tested on the floor version.

**A-02 — OpenCode 2.3.2 schema.** Assistant messages expose `agent`, `model`, `cost`, `tokens`, and `time { created, firstToken, streamed, completed }`; `Model.Ref` is `{ id, providerID, variant? }`; tool parts expose `time { created, ran, completed }`. Missing optional timestamps are normal.

**A-03 — Token semantics.** `tokens.input` excludes cache reads/writes, matching current OpenCode and OpenChamber cumulative `prompt` semantics.

**A-04 — Event payloads.** Coarse lifecycle events include `sessionID` and, for step/tool events, `assistantMessageID` and tool/event identifiers as documented. The floor filter supports the selected types, including archive/unarchive and `session.usage.updated`, but not `session.usage.recorded`.

**A-05 — Runtime storage.** The OpenChamber host Node runtime (Node 24.14+ per current requirements) provides a usable built-in SQLite module on Windows, macOS, and Linux without a post-install native build.

**A-06 — Source uniqueness.** OpenCode session IDs are globally unique enough to key records safely. Stable source anchors plus generation tokens provide additional isolation and prevent stale batches from committing after a host switch.

**A-07 — No title persistence.** Displaying the current host-provided chat title is sufficient for MVP. Historical pickers can use short IDs/timestamps without storing titles.

**A-08 — Read-only cost.** Recorded OpenCode cost is the only MVP cost source, and its reported-vs-estimated provenance is not reliably available per message. Assistant, compaction, and cumulative session values remain separate.

**A-09 — Companion panel.** A separate extension panel is acceptable; the MVP does not need to inject UI into OpenChamber's built-in performance panel.

**A-10 — Event limits.** The 2.7.3 transport limits each transfer to 8,000,000 bytes and upstream inactivity to 20 seconds. The cumulative SSE cap eventually terminates a healthy stream; reconnecting is expected behavior.

**A-11 — Cumulative scope.** `Session.Info.cost`/`tokens` is per-session rather than subtree-inclusive on OpenCode 2.3.2, so disjoint session snapshots can be summed for tree totals. This is release-blocking until verified.

## 23. Open questions

**Q-01 — Blocking: floor-version service contract.** Does an actual OpenChamber 2.7.3 build accept `provides: ["opencode"]`, `keepRunning: true`, `page: true`, and `panel.mobile` in this combination, and does authenticated `/health` become ready within 15 seconds before upstream work? If not, choose the closest supported manifest/startup behavior and document the reduced behavior.

**Q-02 — Blocking: SQLite runtime.** Is `node:sqlite` available in the Electron/service runtime on all three desktop platforms without flags? If not, select a bundled pure-JavaScript store before implementing persistence; do not introduce a post-install native compile silently.

**Q-03 — Blocking: filtered events on 2.7.3.** Are all selected coarse event types accepted by the floor host's filtered `/api/event` proxy, including archive/unarchive, `session.compaction.ended`, `session.usage.updated`, and `session.status`? Confirm `session.usage.recorded` is absent and adjust the filter without adding deltas.

**Q-04 — Pagination parity (ruled by architect; final pass gated on Stage 0 re-test).** On the floor, `cursor.next` is the forward/backfill cursor for both session lists and messages in either order; `cursor.previous` is reverse-only. Cursor+order returns HTTP 400 in all variants; `limit` is not sticky and must be sent with every cursor continuation. Ascending message chains must be captured before RB-02 passes. See §9.1 and `spike/report.md` for the re-test evidence; RB-02 stays blocked until S-05 and S-06 are both complete.

**Q-05 — Blocking: large-message handling.** Verify the 8,000,000-byte transfer cap, 20-second inactivity timeout, cumulative SSE termination, and whether a single assistant message with large tool output can be read at all. The specified fallback is event-derived partial metrics; a supported projection/parts-only route would improve coverage but is not currently granted.

**Q-06 — Cost provenance and cumulative scope.** Does any allowed field identify provider-reported versus catalog-estimated cost, and is `Session.Info.cost`/`tokens` strictly per-session on 2.3.2? Until proven otherwise, keep the combined reported/estimated label and block tree cumulative summation on the scope check.

**Q-07 — Source identity.** Is there a future stable host-provided runtime identifier? If not, retain stable anchors plus source-generation tokens and show source-change ambiguity rather than merging.

**Q-08 — Product defaults.** Confirm 90-day retention, archived sessions excluded by default, automatic selected-chat backfill, and no persisted titles. These are implementable defaults, not user research findings.

**Q-09 — “Tool wait” wording.** Exact permission/user wait is not available from the required reads. Confirm that **After stream** plus separately measured **Tool occupied time** satisfies the intended product question.

**Q-10 — Console path.** Is there a documented, supported Console authentication/export path suitable for an extension? If not, optional Console reconciliation remains omitted.

**Q-11 — Built-in overlap.** OpenChamber's built-in Usage and telemetry views may cover some totals. Confirm that the extension's distinct value is durable per-chat/subagent attribution, historical backfill, and agent/model/tool drill-down rather than duplicate global statistics.

**Q-12 — Benchmark protocol.** What reproducible workload, warmup, sample size, and noise model will turn the model TPS/TTFT targets into release gates? Until agreed, architectural guarantees and CPU/RSS budgets are the gates.

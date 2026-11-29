#!/usr/bin/env node
// Stage 6 / SPEC §9.2 performance protocol (architect-corrected).
// Instruments the BUILT service as a child process with a fake loopback upstream.
// No real host, OpenCode session, prompt, config or workspace is touched.
// Raw samples are generated locally under ignored spike/work/perf.
import http from 'node:http';
import net from 'node:net';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validatedSample, maxHintRates, batchStats, createSamplerContext,
  sampleForContext, pushContextSample } from './perf-sampler.mjs';
import { createPanelObserver } from './panel-observer.mjs';
import { LIVE, BULK, COLD_COUNT, perfSessionList } from './perf-fixture.mjs';
import { isExactRelease } from './perf-release.mjs';

const TOKEN = 'perf-token';
const PAGES = 500;
const ROWS_PER_PAGE = 5;
const REPS = Number(process.env.PERF_BACKFILL_REPS ?? 3);
const IDLE_SECONDS = Number(process.env.PERF_IDLE_SECONDS ?? 60);
const LIVE_SECONDS = Number(process.env.PERF_LIVE_SECONDS ?? 300);
const BACKFILL_TIMEOUT_MS = Number(process.env.PERF_BACKFILL_TIMEOUT_MS ?? 180000);
const COOLDOWN_MS = 2500;
const NODE_BIN = process.env.PERF_NODE_BIN ?? process.execPath;
const RUN = process.env.PERF_RUN ?? 'final';
// Any shortened/overridden workload is diagnostic only and can never PASS release.
const DIAGNOSTIC = process.env.PERF_DIAGNOSTIC === '1'
  || IDLE_SECONDS !== 60 || LIVE_SECONDS !== 300 || REPS !== 3 || COOLDOWN_MS !== 2500;
const out = join(process.cwd(), 'spike', 'work', 'perf');
mkdirSync(out, { recursive: true });

if (process.platform === 'darwin') {
  throw new Error('macOS OS-counter sampling is not implemented here; supply correct sampler evidence before claiming RB-08');
}
const AS_NODE = process.env.PERF_ELECTRON_AS_NODE === '1'
  ? { ELECTRON_RUN_AS_NODE: '1' } : {};
const nodeVersion = execFileSync(NODE_BIN, ['--version'], { encoding: 'utf8', env: { ...process.env, ...AS_NODE } }).trim();
const serviceHash = createHash('sha256').update(readFileSync(join(process.cwd(), 'service', 'main.js'))).digest('hex');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve) => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); });
});

const message = (id, created) => ({
  id, type: 'assistant', agent: 'build',
  model: { id: 'perf-model', providerID: 'opencode', variant: 'high' },
  cost: 0.01, finish: 'stop',
  tokens: { input: 120, output: 40, reasoning: 10, cache: { read: 30, write: 10 } },
  time: { created, firstToken: created + 40, streamed: created + 180, completed: created + 260 },
  content: []
});

const counters = {
  hints: [], routeReads: {}, sessionReads: new Set(), messageReads: 0,
  initialRoutes: 0, continuations: 0, orderOnContinuation: 0,
  discovery: { rootCalls: 0, childCalls: 0, unexpectedChildCalls: 0 }
};
const writers = new Set();
let liveStep = 0;
let backfillOnlySessions = false;
let seedMode = false;

const upstream = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method === 'POST') {
    let size = 0;
    const parts = [];
    req.on('data', (chunk) => { size += chunk.byteLength; parts.push(chunk); });
    req.on('end', () => {
      let sessionId = 'unknown';
      try {
        const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
        sessionId = body?.data?.sessionId ?? body?.sessionId ?? 'unknown';
      } catch {}
      counters.hints.push({ at: Date.now(), chars: size, sessionId });
      res.writeHead(200); res.end('{}');
    });
    return;
  }
  if (url.pathname === '/api/event') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: server.connected\ndata: {}\n\n');
    writers.add(res);
    req.on('close', () => writers.delete(res));
    return;
  }
  const route = url.pathname.replace(/\/[^/]+$/, '/*');
  counters.routeReads[route] = (counters.routeReads[route] ?? 0) + 1;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (url.pathname === '/api/session') {
    const parentID = url.searchParams.get('parentID');
    if (parentID === null || parentID === 'null') counters.discovery.rootCalls += 1;
    else counters.discovery.childCalls += 1;
    const sessions = perfSessionList(parentID === null || parentID === 'null' ? null : parentID, backfillOnlySessions);
    if (parentID && parentID !== 'null' && sessions.length === 0) counters.discovery.unexpectedChildCalls += 1;
    return res.end(JSON.stringify({ data: sessions, cursor: { next: null, previous: null } }));
  }
  const single = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
  if (single) {
    counters.sessionReads.add(single[1]);
    return res.end(JSON.stringify({
      id: single[1], projectID: 'perf_project', cost: 0.03,
      tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 30, write: 10 } },
      time: { created: 100, updated: 200 }
    }));
  }
  const singleMessage = /^\/api\/session\/([^/]+)\/message\/([^/]+)$/.exec(url.pathname);
  if (singleMessage) {
    counters.messageReads += 1;
    return res.end(JSON.stringify(message(singleMessage[2], 1000 + liveStep)));
  }
  const messages = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
  if (messages) {
    counters.messageReads += 1;
    const sessionId = messages[1];
    // Seeding uses a short, terminal chain so the panel child has real steps
    // before cached latency measurements begin.
    if (seedMode && sessionId === LIVE) {
      return res.end(JSON.stringify({
        data: Array.from({ length: ROWS_PER_PAGE }, (_, i) => message(`${LIVE}_seed_${i}`, 1000 + i)),
        cursor: { next: null, previous: null }
      }));
    }
    const cursor = url.searchParams.get('cursor');
    if (cursor) {
      counters.continuations += 1;
      if (url.searchParams.has('order')) counters.orderOnContinuation += 1;
    } else counters.initialRoutes += 1;
    const page = cursor ? Number(cursor.replace(/\D/g, '')) : 0; // tail re-reads page 0
    const rows = Array.from({ length: ROWS_PER_PAGE }, (_, i) => message(`${sessionId}_msg_${page}_${i}`, 1000 + page * ROWS_PER_PAGE + i));
    // Only the isolated backfill session has the long chain. An idle SSE gap
    // must not resync 2,500 rows and bury the live event steps.
    const next = sessionId === BULK && !seedMode && page + 1 < PAGES ? `cursor-${page + 1}` : null;
    return res.end(JSON.stringify({ data: rows, cursor: { next, previous: null } }));
  }
  res.end(JSON.stringify({ data: [] }));
});

/** OS counters must be present, numeric and positive; anything else fails closed. */
async function sampleProcess(pid) {
  if (process.platform === 'win32') {
    const text = (await execFileAsync('powershell', ['-NoProfile', '-Command',
      `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { "{0},{1}" -f $p.CPU, $p.WorkingSet64 }`
    ], { encoding: 'utf8', timeout: 5000 })).stdout.trim();
    const [cpuText, rssText] = text.split(',');
    const cpu = Number(cpuText), rss = Number(rssText);
    if (!Number.isFinite(cpu) || !Number.isFinite(rss) || rss <= 0 || cpu < 0) {
      throw new Error(`invalid OS counters: ${text}`);
    }
    return { cpu, rss };
  }
  const stat = (await execFileAsync('sh', ['-c', `cat /proc/${pid}/stat 2>/dev/null || true`], { encoding: 'utf8' })).stdout.trim().split(/\s+/);
  const status = (await execFileAsync('sh', ['-c', `grep VmRSS /proc/${pid}/status 2>/dev/null || true`], { encoding: 'utf8' })).stdout;
  const cpu = (Number(stat[13] ?? NaN) + Number(stat[14] ?? NaN)) / Number(process.env.CLOCK_TICKS ?? 100);
  const rss = Number(status.match(/\d+/)?.[0] ?? NaN) * 1024;
  if (!Number.isFinite(cpu) || !Number.isFinite(rss) || rss <= 0 || cpu < 0) throw new Error('invalid OS counters');
  return { cpu, rss };
}

function storageSizes(dir) {
  const result = {};
  for (const suffix of ['metrics.sqlite3', 'metrics.sqlite3-wal', 'metrics.sqlite3-shm']) {
    const path = join(dir, suffix);
    result[suffix] = existsSync(path) ? statSync(path).size : 0;
  }
  return result;
}

const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};

const raw = {
  protocol: 'SPEC §9.2 (architect-corrected)', recordedAt: new Date().toISOString(),
  release: { mode: DIAGNOSTIC ? 'diagnostic' : 'exact', diagnostic: DIAGNOSTIC },
  platform: process.platform,
  node: { executable: NODE_BIN, version: nodeVersion, builtServiceSha256: serviceHash },
  workloads: { idleSeconds: IDLE_SECONDS, liveSeconds: LIVE_SECONDS, pages: PAGES, rowsPerPage: ROWS_PER_PAGE, backfillRepetitions: REPS },
  note: 'service-final = SSE emit -> service summary version/index change; panel-render = host hint -> built panel DOM contains the step. They are measured separately.',
  samples: { idle: [], live: [], panel: [], backfill: [] },
  backfillRuns: [],
  panelObserver: { available: false, booted: false },
  batches: [], panelBatches: [], storage: [], dtoCounts: [], responseCounts: [],
  cachedLatenciesMs: [], coldLatenciesMs: [], serviceFinalMs: [], panelRenderMs: [],
  counters: { initial: {}, after: {} }
};

let service = null;

// Every sampling loop owns an immutable identity (PID/phase/bucket/kind/index).
// No later child or phase can feed a sample into an earlier phase's bucket.
const activeContexts = new Set();
function startLoop(ctx) {
  ctx.active = true;
  ctx.promise = sampleLoop(ctx);
  activeContexts.add(ctx);
  return ctx.promise;
}
async function stopLoop(ctx) {
  ctx.active = false;
  if (ctx.promise) await ctx.promise;
  activeContexts.delete(ctx);
}
async function stopAllLoops() {
  for (const ctx of [...activeContexts]) await stopLoop(ctx);
}

async function sampleLoop(ctx) {
  const { pid } = ctx; // captured once; never re-read a mutable global
  while (ctx.active) {
    const sample = sampleForContext(ctx, Date.now(), await sampleProcess(pid));
    pushContextSample(ctx, sample);
    await sleep(2000);
  }
}

function api(port, path, options = {}) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { Authorization: `Bearer ${TOKEN}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
    method: options.body ? 'POST' : 'GET',
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(options.timeout ?? 10000)
  });
}
async function getJson(port, path) {
  const response = await api(port, path);
  if (!response.ok) throw new Error(`unexpected HTTP ${response.status} for ${path}`);
  return response.json(); // consumes the body
}

/** Consume the body, assert status, and retain only privacy-safe byte/count metadata. */
const responseCounts = raw.responseCounts;
const syntheticSession = (path) => {
  const match = /^\/v1\/session\/([^/?]+)/.exec(path);
  const id = match?.[1] ?? null;
  // Only the harness's synthetic IDs are ever retained.
  return id && (id === LIVE || id === BULK || /^ses_cold_\d+$/.test(id)) ? id : null;
};
async function measuredGet(port, path) {
  const response = await api(port, path);
  if (!response.ok) throw new Error(`unexpected HTTP ${response.status} for ${path}`);
  const text = await response.text();
  const envelope = JSON.parse(text);
  const data = envelope?.data ?? {};
  const counts = {
    sessionId: syntheticSession(path),
    bytes: Buffer.byteLength(text),
    indexedSteps: data.indexedSteps ?? null,
    latestSteps: Array.isArray(data.latestSteps) ? data.latestSteps.length : null,
    failureRetries: data.failures?.retries ?? null,
    overflowCount: data.overflowCount ?? null
  };
  responseCounts.push(counts);
  return counts;
}

async function startService(port, dataDir) {
  service = spawn(NODE_BIN, ['service/main.js'], {
    cwd: process.cwd(), stdio: 'ignore',
    env: {
      ...process.env, ...AS_NODE,
      OPENCHAMBER_SERVICE_PORT: String(port), OPENCHAMBER_SERVICE_TOKEN: TOKEN,
      OPENCHAMBER_SERVICE_DATA_DIR: dataDir,
      OPENCHAMBER_OPENCODE_URL: `http://127.0.0.1:${upstreamPort}`,
      OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${upstreamPort}`
    }
  });
  for (let i = 0; i < 100; i += 1) {
    try { if ((await api(port, '/health')).ok) return; } catch {}
    await sleep(100);
  }
  throw new Error('service did not become healthy');
}

async function stopService() {
  await stopAllLoops();
  service?.kill('SIGTERM');
  await sleep(400);
  service = null;
}

const upstreamPort = await new Promise((resolve) => upstream.listen(0, '127.0.0.1', () => resolve(upstream.address().port)));
const baselinePath = join(out, `raw-samples-${RUN}.json`);
let baselineCopyWritten = false;

try {
  // Preserve the previous (baseline) evidence before overwriting the final file.
  try {
    readFileSync(baselinePath);
    writeFileSync(join(out, 'raw-samples-baseline.json'), readFileSync(baselinePath));
    baselineCopyWritten = true;
  } catch {}

  // --- Phase A: one child for idle, live and panel traffic. ---
  const portA = await freePort();
  const dirA = mkdtempSync(join(tmpdir(), 'oc-perf-a-'));
  await startService(portA, dirA);
  const panelObserver = await createPanelObserver({ servicePort: portA, token: TOKEN, sessionId: LIVE })
    .catch(() => null);
  raw.panelObserver = { available: !!panelObserver, booted: !!panelObserver };
  const idleCtx = createSamplerContext({ pid: service.pid, phase: 'idle', bucket: raw.samples.idle,
    batchKind: 'idle', batchIndex: 0 });
  startLoop(idleCtx);
  await sleep(IDLE_SECONDS * 1000);
  await stopLoop(idleCtx);

  const liveSampleStart = raw.samples.live.length;
  const liveCtx = createSamplerContext({ pid: service.pid, phase: 'live', bucket: raw.samples.live,
    batchKind: 'live', batchIndex: 0 });
  startLoop(liveCtx);
  const started = Date.now();
  while (Date.now() - started < LIVE_SECONDS * 1000) {
    liveStep += 1;
    const before = await getJson(portA, `/v1/session/${LIVE}?scope=own`);
    const beforeCount = before.data?.indexedSteps ?? 0;
    const frame = `event: session.step.ended\ndata: ${JSON.stringify({ sessionID: LIVE, assistantMessageID: `perf_live_${liveStep}` })}\n\n`;
    for (const writer of writers) writer.write(frame);
    const emitAt = Date.now();
    for (let i = 0; i < 100; i += 1) {
      const summary = await getJson(portA, `/v1/session/${LIVE}?scope=own`);
      if ((summary.data?.indexedSteps ?? 0) > beforeCount || (summary.data?.aggregateVersion ?? 0) > (before.data?.aggregateVersion ?? 0)) {
        raw.serviceFinalMs.push(Date.now() - emitAt);
        if (panelObserver) {
          const rendered = await panelObserver.measure(`perf_live_${liveStep}`);
          if (rendered !== null) raw.panelRenderMs.push(rendered);
        }
        break;
      }
      await sleep(50);
    }
    await sleep(COOLDOWN_MS);
  }

  const liveSamples = raw.samples.live.slice(liveSampleStart);
  const liveStats = batchStats(liveSamples);
  raw.batches.push({
    ...liveStats, kind: 'live', index: 0,
    observations: raw.serviceFinalMs.length, renders: raw.panelRenderMs.length,
    storage: storageSizes(dirA)
  });
  raw.storage.push({ kind: 'live', index: 0, pid: liveStats.pid, ...storageSizes(dirA) });
  await stopLoop(liveCtx);
  panelObserver?.close();
  await stopService();
  rmSync(dirA, { recursive: true, force: true });

  // Panel traffic runs in small fresh-child batches so populated cached reads
  // and distinct cold summaries cannot accumulate in one process's working set.
  // IMPORTANT: every RSS/CPU sample here (and the start/end endpoint readings)
  // is taken from the spawned *service child* PID. The happy-dom panel observer
  // executes in the tester/parent process and its memory is deliberately kept
  // separate; no panel-traffic service-child figure includes the tester.
  async function panelBatch(kind, count, offset) {
    const port = await freePort();
    const dir = mkdtempSync(join(tmpdir(), `oc-perf-${kind}-`));
    await startService(port, dir);
    const sampleStart = raw.samples.panel.length;
    const startRss = (await sampleProcess(service.pid)).rss;
    const panelCtx = createSamplerContext({ pid: service.pid, phase: 'panel', bucket: raw.samples.panel,
      batchKind: kind, batchIndex: offset });
    startLoop(panelCtx);
    if (kind === 'cached') {
      seedMode = true;
      const seededJob = await (await api(port, `/v1/session/${LIVE}/backfill`, { body: { scope: 'own', mode: 'full' } })).json();
      const seededId = seededJob.data?.jobId ?? seededJob.jobId;
      for (let i = 0; i < 100; i += 1) {
        const job = await getJson(port, `/v1/jobs/${seededId}`);
        if (['completed', 'failed', 'paused'].includes(job.data?.state ?? job.state ?? '')) break;
        await sleep(50);
      }
      seedMode = false;
    }
    for (let i = 0; i < count; i += 1) {
      const index = offset + i;
      const path = kind === 'cached'
        ? `/v1/session/${LIVE}?scope=own`
        : `/v1/session/ses_cold_${index}?scope=own`;
      const t = performance.now();
      const counts = await measuredGet(port, path);
      (kind === 'cached' ? raw.cachedLatenciesMs : raw.coldLatenciesMs).push(performance.now() - t);
      if (kind === 'cached' && offset === 0 && i === 0) raw.panelObserver.seededIndexedSteps = counts.indexedSteps ?? 0;
    }
    const endRss = (await sampleProcess(service.pid)).rss;
    const samples = raw.samples.panel.slice(sampleStart);
    const stats = batchStats(samples, startRss, endRss);
    // A fast batch can finish between 2 s sampler ticks, so no periodic sample
    // exists to carry the tag. The batch identity is known from the harness
    // configuration and is recorded explicitly rather than left null.
    raw.panelBatches.push({ ...stats, kind, index: offset, pid: service.pid,
      batchKind: kind, batchIndex: offset, readCount: count, storage: storageSizes(dir) });
    raw.storage.push({ kind, index: offset, pid: service.pid, ...storageSizes(dir) });
    raw.dtoCounts.push({ kind, index: offset, indexedSteps: responseCounts.at(-1)?.indexedSteps ?? 0 });
    await sleep(1500);
    await stopLoop(panelCtx);
    await stopService();
    rmSync(dir, { recursive: true, force: true });
  }
  for (let batch = 0; batch < 24; batch += 1) await panelBatch('cached', 10, batch * 10);
  for (let batch = 0; batch < 4; batch += 1) await panelBatch('cold', 60, batch * 60);

  const cpuFraction = (samples) => {
    const pairs = samples.filter((s) => Number.isFinite(s.cpuDeltaSeconds) && Number.isFinite(s.elapsedSeconds) && s.elapsedSeconds > 0);
    if (!pairs.length) return null;
    // Zero deltas are a real idle measurement; counter validity is enforced by
    // validatedSample on every sample before it reaches this function.
    return pairs.reduce((sum, s) => sum + s.cpuDeltaSeconds, 0) / pairs.reduce((sum, s) => sum + s.elapsedSeconds, 0);
  };
  const rssStats = (samples) => samples.length ? {
    currentBytes: samples[samples.length - 1].rss,
    peakBytes: Math.max(...samples.map((s) => s.rss)),
    minBytes: Math.min(...samples.map((s) => s.rss))
  } : null;

  // --- Phase B: fresh child per backfill repetition (isolated memory). ---
  // Keep the SSE stream alive with the expected marker so the 20 s inactivity
  // gap logic cannot bump the source generation mid-backfill.
  backfillOnlySessions = true;
  const keepalive = setInterval(() => {
    for (const writer of writers) writer.write('event: server.connected\ndata: {}\n\n');
  }, 5000);
  for (let rep = 0; rep < REPS; rep += 1) {
    const port = await freePort();
    const dir = mkdtempSync(join(tmpdir(), `oc-perf-b${rep}-`));
    await startService(port, dir);
    const sampleStart = raw.samples.backfill.length;
    const beforeRss = (await sampleProcess(service.pid)).rss;
    const backfillCtx = createSamplerContext({ pid: service.pid, phase: 'backfill', bucket: raw.samples.backfill,
      batchKind: 'backfill', batchIndex: rep });
    startLoop(backfillCtx);
    const continuationsBefore = counters.continuations;
    const initialBefore = counters.initialRoutes;
    const startAt = Date.now();
    const startedJob = await (await api(port, `/v1/session/${BULK}/backfill`, { body: { scope: 'own', mode: 'full' } })).json();
    const jobId = startedJob.data?.jobId ?? startedJob.jobId;
    let job = null;
    while (Date.now() - startAt < BACKFILL_TIMEOUT_MS) {
      job = await getJson(port, `/v1/jobs/${jobId}`);
      if (['completed', 'failed', 'paused'].includes(job.data?.state ?? job.state ?? '')) break;
      await sleep(500);
    }
    const activeDurationMs = Date.now() - startAt;
    // Stop workload sampling before verification reads: those load all 2,500
    // steps into memory for the tester and are not part of the backfill phase.
    await stopLoop(backfillCtx);
    const rssAtCompletion = (await sampleProcess(service.pid)).rss;
    const summary = await getJson(port, `/v1/session/${BULK}?scope=own`);
    const steps = await getJson(port, `/v1/session/${BULK}/steps?scope=own&limit=1`);
    const rssAfterVerification = (await sampleProcess(service.pid)).rss;
    const runsPid = service.pid;
    const backfillStorage = storageSizes(dir); // before temp-dir cleanup
    await stopService();
    rmSync(dir, { recursive: true, force: true });
    const runSamples = raw.samples.backfill.slice(sampleStart);
    const runStats = batchStats(runSamples, beforeRss, rssAtCompletion);
    raw.backfillRuns.push({
      cpuFraction: runStats.cpuFraction, rss: {
        currentBytes: runStats.endRssBytes, peakBytes: runStats.peakRssBytes, minBytes: runStats.startRssBytes
      }, sampleCount: runSamples.length,
      rep, jobId, job: job?.data ?? job ?? null,
      commitedPages: (job?.data ?? job)?.pagesCommitted ?? null,
      indexedSteps: summary.data?.indexedSteps ?? null,
      overflowCount: steps.data?.overflowCount ?? null,
      historyComplete: summary.data?.historyComplete ?? null,
      activeDurationMs, isolatedStartRssBytes: beforeRss,
      rssAtCompletionBytes: rssAtCompletion, rssAfterVerificationBytes: rssAfterVerification,
      continuations: counters.continuations - continuationsBefore,
      initialRoutes: counters.initialRoutes - initialBefore,
      orderOnContinuation: counters.orderOnContinuation,
      pid: runsPid, storage: backfillStorage
    });
    raw.storage.push({ kind: 'backfill', index: rep, pid: runsPid, ...backfillStorage });
    raw.batches.push({ ...runStats, kind: 'backfill', index: rep, pid: runsPid, observations: runSamples.length });
  }

  clearInterval(keepalive);
  const allBackfillSamples = raw.samples.backfill;
  const hintRates = maxHintRates(counters.hints);
  raw.counters.after = {
    hints: counters.hints.length,
    maxHintsPerSecond: hintRates.maxHintsPerSecond,
    maxHintsPerRootPerSecond: hintRates.maxHintsPerRootPerSecond,
    maxHintCharsPerSecond: hintRates.maxHintCharsPerSecond,
    routeReads: counters.routeReads,
    distinctSessionReads: counters.sessionReads.size,
    messageReads: counters.messageReads,
    continuations: counters.continuations,
    initialRoutes: counters.initialRoutes,
    orderOnContinuation: counters.orderOnContinuation
  };
  // Live summary is derived from the recorded live batch only: its identity is
  // pinned to the live service child, so no later panel child can contaminate it.
  const liveBatch = raw.batches.find((b) => b.kind === 'live');
  const liveSampleStats = rssStats(raw.samples.live);
  const liveSummaryRss = liveBatch && liveSampleStats
    ? { ...liveSampleStats, currentBytes: liveBatch.endRssBytes, peakBytes: liveBatch.peakRssBytes }
    : liveSampleStats;
  raw.summary = {
    idleCpuFraction: cpuFraction(raw.samples.idle),
    liveCpuFraction: liveBatch?.cpuFraction ?? cpuFraction(raw.samples.live),
    panelCpuFraction: cpuFraction(raw.samples.panel),
    backfillCpuFraction: cpuFraction(allBackfillSamples),
    idleRss: rssStats(raw.samples.idle), liveRss: liveSummaryRss,
    panelRss: rssStats(raw.samples.panel), backfillRss: rssStats(allBackfillSamples),
    cachedP95Ms: percentile(raw.cachedLatenciesMs, 95),
    coldP95Ms: percentile(raw.coldLatenciesMs, 95),
    serviceFinalP95Ms: percentile(raw.serviceFinalMs, 95),
    panelRenderP95Ms: percentile(raw.panelRenderMs, 95),
    panelRenderObservations: raw.panelRenderMs.length,
    baselineRetained: baselineCopyWritten
  };
  const s = raw.summary;
  const repsValid = raw.backfillRuns.length >= REPS && raw.backfillRuns.every((run) =>
    run.commitedPages === PAGES && run.indexedSteps === PAGES * ROWS_PER_PAGE
    && run.job?.state === 'completed' && run.historyComplete === true
    && run.continuations === PAGES - 1 && run.orderOnContinuation === 0
    && run.sampleCount >= 3 && run.cpuFraction !== null && run.rss !== null);
  const countersValid = raw.counters.after.maxHintsPerSecond < 30
    && raw.counters.after.maxHintsPerRootPerSecond <= 1
    && raw.counters.after.maxHintCharsPerSecond < 256000
    && raw.counters.after.orderOnContinuation === 0;
  // OS counters are already validated as finite and RSS > 0 by validatedSample.
  // A zero CPU delta on a genuinely idle phase is real evidence, not a missing counter.
  const samplesValid = ['idle', 'live', 'panel', 'backfill'].every((p) =>
    raw.samples[p].length >= 3 && raw.samples[p].every((sample) => Number.isFinite(sample.cpu) && sample.rss > 0))
    && s.idleCpuFraction !== null && s.liveCpuFraction !== null && s.backfillCpuFraction !== null;
  // Exact release mode: no reduced workload, diagnostic override or missing tag may PASS.
  const releaseValid = isExactRelease({
    config: { diagnostic: DIAGNOSTIC, idleSeconds: IDLE_SECONDS, liveSeconds: LIVE_SECONDS,
      backfillReps: REPS, cooldownMs: COOLDOWN_MS },
    raw
  });
  raw.release = { mode: DIAGNOSTIC ? 'diagnostic' : 'exact', diagnostic: DIAGNOSTIC, exact: releaseValid };
  raw.verdict = releaseValid && samplesValid && repsValid && countersValid
    && s.idleCpuFraction < 0.002 && s.liveCpuFraction < 0.01 && s.backfillCpuFraction < 0.1
    && s.idleRss.peakBytes <= 67108864
    && raw.batches.every((b) => b.peakRssBytes !== null && b.peakRssBytes <= 67108864)
    && raw.panelBatches.length >= 2
    && raw.panelBatches.every((b) => b.peakRssBytes !== null && b.peakRssBytes <= 67108864)
    && raw.backfillRuns.every((run) => run.cpuFraction < 0.1 && run.rss.peakBytes <= 67108864)
    && s.cachedP95Ms <= 250 && s.coldP95Ms <= 1000 && s.serviceFinalP95Ms <= 2000
    && raw.cachedLatenciesMs.length >= 100 && raw.coldLatenciesMs.length >= 100 && raw.serviceFinalMs.length >= 100
    && raw.panelObserver.booted && (raw.panelObserver.seededIndexedSteps ?? 0) > 0
    && s.panelRenderObservations >= 100 && s.panelRenderP95Ms !== null && s.panelRenderP95Ms <= 2000
    ? 'PASS' : 'FAIL';

  writeFileSync(baselinePath, JSON.stringify(raw, null, 2));
  console.log(JSON.stringify({
    verdict: raw.verdict, summary: s, counters: raw.counters.after,
    backfillRuns: raw.backfillRuns, batches: raw.batches, panelBatches: raw.panelBatches,
    dtoCounts: raw.dtoCounts, storage: raw.storage, node: raw.node, raw: baselinePath
  }, null, 2));
} finally {
  await stopService();
  writers.clear();
  await new Promise((resolve) => upstream.close(() => resolve()));
}

#!/usr/bin/env node
// OPT-IN isolated real-host smoke. Never added to `npm run check` or CI.
// Fail closed unless isolation AND current-chat selection are proven by
// structured operator evidence, not by guessed path names.
import { existsSync, readFileSync, readdirSync } from 'node:fs';

const BLOCKED = (reason) => {
  console.error(`SMOKE BLOCKED — ${reason}`);
  process.exit(2);
};
const staticFailure = (error) => {
  console.error(`SMOKE FAILED — ${error?.code ?? error?.name ?? 'SMOKE_FAILED'}`);
  console.error('Static failure only: no response body, URL, token, title or transcript is printed.');
  process.exit(1);
};

async function main() {
  const required = [
    'OPENCHAMBER_REAL_SERVICE_URL', 'OPENCHAMBER_REAL_SERVICE_TOKEN',
    'OPENCHAMBER_REAL_SESSION_ID', 'OPENCHAMBER_REAL_HOST_VERSION',
    'OPENCHAMBER_REAL_LAUNCH_EVIDENCE', 'OPENCHAMBER_REAL_ONREADY_EVIDENCE'
  ];
  for (const key of required) if (!process.env[key]) return BLOCKED(`missing ${key}`);

  // Structured launch evidence binds the isolated profile and service data dir
  // to this run; no path-name heuristics are used.
  let launch;
  try { launch = JSON.parse(readFileSync(process.env.OPENCHAMBER_REAL_LAUNCH_EVIDENCE, 'utf8')); }
  catch { return BLOCKED('launch evidence is not readable JSON'); }
  if (launch.isolated !== true || !launch.profileDir || !launch.serviceDataDir) {
    return BLOCKED('launch evidence does not assert an isolated profile/data dir');
  }
  if (launch.profileDir !== process.env.OPENCHAMBER_REAL_PROFILE_DIR
    || launch.serviceDataDir !== process.env.OPENCHAMBER_REAL_SERVICE_DATA_DIR) {
    return BLOCKED('launch evidence paths do not match the supplied profile/data dirs');
  }
  let url;
  try { url = new URL(process.env.OPENCHAMBER_REAL_SERVICE_URL); }
  catch { return BLOCKED('service URL is not a valid absolute URL'); }
  if (url.username || url.password) return BLOCKED('service URL must not contain credentials');
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)) {
    return BLOCKED('service URL must use a loopback hostname');
  }
  const base = url.href.replace(/\/+$/, '');
  // Bind the evidence to the actual service URL/identity and to a fresh run.
  if (launch.serviceUrl !== base || launch.hostVersion !== process.env.OPENCHAMBER_REAL_HOST_VERSION) {
    return BLOCKED('launch evidence is not bound to this service URL/host identity');
  }
  if (launch.fresh !== true || typeof launch.startedAt !== 'number'
    || launch.startedAt > Date.now() || Date.now() - launch.startedAt > 30 * 60_000) {
    return BLOCKED('launch evidence does not prove a fresh run');
  }
  for (const dir of [launch.profileDir, launch.serviceDataDir]) {
    if (!existsSync(dir)) return BLOCKED('isolated directory does not exist');
    try { readdirSync(dir); } catch { return BLOCKED('isolated directory is not readable'); }
  }
  // Freshness comes from launch/run evidence and live service status, never
  // from an empty data directory (the service creates files during init).

  // Structured onReady selection evidence: the host selected this chat.
  let selection;
  try { selection = JSON.parse(readFileSync(process.env.OPENCHAMBER_REAL_ONREADY_EVIDENCE, 'utf8')); }
  catch { return BLOCKED('onReady evidence is not readable JSON'); }
  if (selection.onReady !== true || selection.sessionId !== process.env.OPENCHAMBER_REAL_SESSION_ID) {
    return BLOCKED('onReady evidence does not prove selection of the requested session');
  }

  const token = process.env.OPENCHAMBER_REAL_SERVICE_TOKEN;
  const request = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error', // never follow a redirect: it must not receive the token
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw Object.assign(new Error('HTTP_ERROR'), { code: `HTTP_${response.status}` });
    return JSON.parse(await response.text()).data;
  };
  const get = (path) => request('GET', path);
  const post = (path, body) => request('POST', path, body);

  const status = await get('/v1/status');
  if (!status?.localReady) return BLOCKED('host service not locally ready');

  const session = process.env.OPENCHAMBER_REAL_SESSION_ID;
  const announced = await post(`/v1/session/${encodeURIComponent(session)}/backfill`,
    { scope: 'own', mode: 'recent', trigger: 'panel-open' });
  if (!announced?.job?.jobId) return BLOCKED('panel-open did not return a JobDTO');

  const list = await get('/v1/sessions?limit=20');
  if (!Array.isArray(list?.items) || list.items[0]?.sessionId !== session || list.items[0]?.isCurrent !== true) {
    return BLOCKED('current-first session listing not observed');
  }

  const started = Date.now();
  let job = announced.job;
  while (Date.now() - started < 30000) {
    job = await get(`/v1/jobs/${encodeURIComponent(job.jobId)}`);
    if (['completed', 'failed', 'paused'].includes(job.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
  if (job.state !== 'completed' || job.mode !== 'recent' || job.scope !== 'own' || job.pagesCommitted !== 1) {
    return BLOCKED('recent job did not complete with one page');
  }

  const summary = await get(`/v1/session/${encodeURIComponent(session)}?scope=own`);
  const totalTokens = summary?.totalTokens?.value; // SummaryDTO.totalTokens
  const recordedCost = summary?.sessionRecordedCost?.value;
  const hasMeasure = (totalTokens !== null && totalTokens !== undefined)
    || (recordedCost !== null && recordedCost !== undefined); // zero counts as a valid measure
  if (!(summary?.indexedSteps > 0) || !hasMeasure) return BLOCKED('summary lacks indexed steps or a token/cost measure');

  const steps = await get(`/v1/session/${encodeURIComponent(session)}/steps?scope=own&limit=20`);
  if (!Array.isArray(steps?.items) || !steps.items.some((item) => item.status === 'completed')) {
    return BLOCKED('no assistant step row with completed status');
  }

  const repeat = await post(`/v1/session/${encodeURIComponent(session)}/backfill`,
    { scope: 'own', mode: 'recent', trigger: 'panel-open' });
  if (repeat.jobId !== announced.jobId || repeat.job.pagesCommitted !== 1) return BLOCKED('repeat panel-open was not a no-op');

  console.log(`SMOKE PASS — version=${process.env.OPENCHAMBER_REAL_HOST_VERSION} job=${job.state} pages=${job.pagesCommitted}`);
}

main().catch(staticFailure);

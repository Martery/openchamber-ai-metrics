import { applyHostReady } from '@openchamber/sdk/ui';
import type { HostReadyContext } from '@openchamber/sdk';
import type {
  HostTokens, JobDTO, Page, Scope, SessionListItem, StatusDTO, SummaryDTO, TreeRowDTO
} from '../shared/contracts';
import { host, isCurrent, nextRequestGeneration, onServiceEvent, serviceGet, servicePost, transportFailure } from './host';
import { mountSummary } from './summary';
import { mountHistory } from './history';
import { mountSteps } from './steps';
import { mountBreakdowns } from './breakdowns';
import { mountReconciliation } from './reconciliation';
import { mountSettings } from './settings';
import { mountFailures } from './failures';
import { mountGlossary } from './glossary';
import { crossCheckAllowed, readHostTokens } from './host-tokens';
import { setLocale } from './components';
import { el } from './ui';
import './styles.css';

const container = document.getElementById('root') ?? document.body;
const errorBanner = el('div', 'oc-error');
errorBanner.setAttribute('role', 'alert');
errorBanner.hidden = true;
const errorText = el('span', 'oc-error-text');
const retryButton = el('button', 'oc-button', 'Retry');
retryButton.type = 'button';
retryButton.addEventListener('click', () => { void refresh(); });
errorBanner.append(errorText, retryButton);
container.append(errorBanner);

const summary = mountSummary(container);
const historyRoot = el('div');
container.append(historyRoot);
const stepsRoot = el('div');
container.append(stepsRoot);
const breakdownRoot = el('div');
container.append(breakdownRoot);
const reconRoot = el('div');
container.append(reconRoot);
const failuresRoot = el('div');
container.append(failuresRoot);
const settingsRoot = el('div');
container.append(settingsRoot);
const glossaryRoot = el('div');
container.append(glossaryRoot);

let sessionId: string | null = null;
let hostSessionId: string | null = null;
let appliedHostSessionId: string | null = null;
let scope: Scope = 'own';
let cached: SummaryDTO | null = null;
let statusDTO: StatusDTO | null = null;
let sessionPage: Page<SessionListItem> = { items: [], nextCursor: null, overflowCount: 0 };
let treePage: Page<TreeRowDTO> | null = null;
let hostTokens: HostTokens | null = null;
let busy = false;
let errorMessage: string | null = null;
let errorCode: string | null = null;
let locale: string | undefined = undefined;
let offline = false;
let sessionsGeneration = 0;
let treeGeneration = 0;

type BackfillEnvelope = { jobId: string; resumed: boolean; job: JobDTO };
type TrackedJob = { seq: number; job: JobDTO; sessionId: string; scope: Scope; hostAnnounced: boolean };
let postSeq = 0;
let tracked: TrackedJob | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollSeq = 0;
let pollRequestSeq = 0;
let pollInFlight: number | null = null;
let cleared = false;

const TERMINAL = new Set(['completed', 'failed', 'paused']);

/**
 * Precedence: the job from a relevant POST, then the selected session's
 * summary job, then a status job matching the selected session and scope.
 */
function trackedJob(): JobDTO | null {
  if (tracked?.job?.jobId) return tracked.job;
  const fromSummary = cached?.backfillJob;
  if (fromSummary?.jobId && fromSummary.sessionId === sessionId && fromSummary.scope === scope) return fromSummary;
  const candidates = (statusDTO?.backfillJobs ?? [])
    .filter((job) => !!job?.jobId && job.sessionId === sessionId && job.scope === scope);
  return candidates.find((job) => !TERMINAL.has(job.state)) ?? candidates[0] ?? null;
}

/** Track a POST result; terminal jobs are never polled, just refreshed once. */
function trackJob(entry: TrackedJob): void {
  tracked = entry;
  if (!TERMINAL.has(entry.job.state)) startPolling(entry);
}

/** Invalidate every outstanding poll; refresh exactly once when requested. */
function stopPolling(refreshAfter = false): void {
  pollSeq += 1;
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  pollInFlight = null;
  if (refreshAfter) { void loadSessions(false); void refresh(); }
}

function startPolling(entry: TrackedJob): void {
  if (document.hidden || cleared) return;
  stopPolling(false);
  const seq = pollSeq;
  pollTimer = setInterval(() => {
    if (pollInFlight !== null || pollSeq !== seq || document.hidden || cleared
      || tracked?.seq !== entry.seq || !tracked?.job?.jobId) return;
    const jobId = tracked.job.jobId;
    const requestId = ++pollRequestSeq;
    pollInFlight = requestId;
    void serviceGet<JobDTO>(`/v1/jobs/${encodeURIComponent(jobId)}`)
      .then((result) => {
        if (pollSeq !== seq || pollInFlight !== requestId || tracked?.seq !== entry.seq
          || document.hidden || cleared) return;
        if (!result.ok || !result.data?.jobId) return;
        tracked!.job = result.data;
        render();
        if (TERMINAL.has(result.data.state)) stopPolling(true);
      })
      .finally(() => { if (pollInFlight === requestId) pollInFlight = null; });
  }, 850);
  pollTimer.unref?.();
}

const steps = mountSteps(stepsRoot);
const breakdowns = mountBreakdowns(breakdownRoot);
const reconciliation = mountReconciliation(reconRoot);
const failures = mountFailures(failuresRoot);
const settings = mountSettings(settingsRoot, {
  onClear: () => {
    // A clear invalidates every visible snapshot and job; re-announce the
    // preserved host-current chat through the shared resolution path.
    cached = null;
    statusDTO = null;
    treePage = null;
    tracked = null;
    postSeq += 1;
    cleared = true;
    stopPolling(false);
    void refresh().then(() => { if (appliedHostSessionId) void announceCurrent(appliedHostSessionId); });
  }
});
mountGlossary(glossaryRoot);

const history = mountHistory(historyRoot, {
  onSelect: (id) => { sessionId = id; treePage = null; postSeq += 1; tracked = null; stopPolling(false); void refresh(); },
  onScope: (next) => {
    scope = next; treePage = null;
    const hostJob = tracked?.hostAnnounced && tracked.scope === 'own'
      && tracked.job.mode === 'recent' && tracked.job.trigger === 'panel-open';
    if (tracked && !hostJob) { postSeq += 1; tracked = null; stopPolling(false); }
    void refresh();
  },
  onBackfill: (mode) => { void startBackfill(mode); },
  onCancel: () => { void cancelBackfill(); },
  onRefresh: () => {
    // No indexed metrics means the empty-state action must start a recent job.
    if (!cached || cached.indexedSteps === null || cached.indexedSteps <= 0) void startBackfill('recent');
    else void refresh();
  },
  onLoadMoreSessions: () => { void loadSessions(true); },
  onLoadMoreTree: () => { void loadTree(true); }
});

function sessionIdFrom(ctx: HostReadyContext): string | null {
  const session = (ctx as any).session;
  if (!session) return null;
  return typeof session === 'string' ? session : (session.id ?? session.sessionId ?? null);
}

function showError(code: string | undefined): void {
  errorCode = code ?? null;
  offline = code === 'OFFLINE' || code === 'SERVICE_UNAVAILABLE';
  errorMessage = code === 'PERMISSION_REQUIRED'
    ? 'Permission required. Re-enable the AI Metrics extension and its OpenCode read access to continue.'
    : offline
      ? 'Offline — showing the last successful snapshot. Local metrics are preserved.'
      : (code ? 'Service temporarily unavailable. Retry once; local metrics are preserved.' : null);
  errorText.textContent = errorMessage ?? '';
  errorBanner.hidden = !errorMessage;
  errorBanner.dataset.tone = offline ? 'warning' : errorMessage ? 'error' : '';
  retryButton.hidden = !errorMessage || code === 'PERMISSION_REQUIRED';
}

function render(): void {
  const crossCheckHost = crossCheckAllowed(hostTokens, hostSessionId, sessionId, scope, cached?.scope)
    ? hostTokens : null;
  summary.update({
    summary: cached, status: statusDTO, loading: busy,
    hasSession: !!sessionId, offline, locale, hostTokens: crossCheckHost
  });
  history.update(sessionPage, sessionId, scope, cached, statusDTO, treePage, busy, trackedJob());
  reconciliation.update(cached?.reconciliation ?? null);
  failures.update(cached?.failureEvents ?? []);
}

async function loadSessions(append = false): Promise<void> {
  const generation = ++sessionsGeneration;
  const query = new URLSearchParams({ limit: '20' });
  const cursor = sessionPage.nextCursor;
  if (append && cursor) query.set('cursor', cursor);
  try {
    const result = await serviceGet<Page<SessionListItem>>(`/v1/sessions?${query.toString()}`);
    if (generation !== sessionsGeneration) return; // superseded by a newer page request
    if (!result.ok) { showError(result.error.code); return; }
    sessionPage = {
      items: append ? [...sessionPage.items, ...result.data.items] : result.data.items,
      nextCursor: result.data.nextCursor,
      overflowCount: result.data.overflowCount
    };
    render();
  } catch (error) {
    if (generation === sessionsGeneration) showError(transportFailure(error).error.code);
  }
}

async function loadTree(append = false): Promise<void> {
  if (!sessionId || scope !== 'tree') { treePage = null; return; }
  const generation = ++treeGeneration;
  const selected = sessionId;
  const query = new URLSearchParams({ scope: 'tree', limit: '100' });
  const cursor = treePage?.nextCursor ?? null;
  if (append && cursor) query.set('cursor', cursor);
  try {
    const result = await serviceGet<Page<TreeRowDTO>>(
      `/v1/session/${encodeURIComponent(selected)}/tree?${query.toString()}`
    );
    if (generation !== treeGeneration || selected !== sessionId || scope !== 'tree') return;
    if (!result.ok) { showError(result.error.code); return; }
    treePage = {
      items: append ? [...(treePage?.items ?? []), ...result.data.items] : result.data.items,
      nextCursor: result.data.nextCursor,
      overflowCount: result.data.overflowCount
    };
    render();
  } catch (error) {
    if (generation === treeGeneration) showError(transportFailure(error).error.code);
  }
}

async function refresh(): Promise<void> {
  const generation = nextRequestGeneration();
  busy = true;
  render();
  const selected = sessionId;
  const currentScope = scope;
  try {
    const [status, summaryResult] = await Promise.all([
      serviceGet<StatusDTO>('/v1/status'),
      selected ? serviceGet<SummaryDTO>(`/v1/session/${encodeURIComponent(selected)}?scope=${currentScope}`) : Promise.resolve(null)
    ]);
    if (!isCurrent(generation)) return;
    if (status.ok) statusDTO = status.data;
    // A failed summary keeps the last good snapshot: never overwrite with zeros/null.
    const failure = !status.ok ? status.error : (summaryResult && !summaryResult.ok ? summaryResult.error : null);
    if (summaryResult?.ok) cached = summaryResult.data;
    showError(failure?.code);
  } catch (error) {
    if (isCurrent(generation)) showError(transportFailure(error).error.code);
  } finally {
    if (!isCurrent(generation)) return;
    busy = false;
    render();
    if (sessionId && !errorMessage) {
      void steps.refresh(sessionId, scope);
      void breakdowns.refresh(sessionId, scope);
      void loadTree(false);
    }
  }
}

async function startBackfill(mode: 'recent' | 'full'): Promise<void> {
  if (!sessionId) return;
  const selected = sessionId;
  const selectedScope = scope;
  const seq = ++postSeq;
  busy = true;
  render();
  try {
    const result = await servicePost<BackfillEnvelope>(`/v1/session/${encodeURIComponent(selected)}/backfill`,
      { scope: selectedScope, mode, trigger: 'manual' });
    if (seq !== postSeq || selected !== sessionId || selectedScope !== scope) return; // stale/out-of-order response
    if (!result.ok) showError(result.error.code);
    else if (result.data?.job?.jobId) {
      trackJob({ seq, job: result.data.job, sessionId: selected, scope: selectedScope, hostAnnounced: false });
    }
    await loadSessions(false);
  } catch (error) {
    showError(transportFailure(error).error.code);
  } finally {
    if (seq === postSeq) { busy = false; await refresh(); }
  }
}

/** Automatic own/recent announcement for the host-selected chat, once per selection. */
async function announceCurrent(id: string): Promise<void> {
  const seq = ++postSeq;
  cleared = false;
  try {
    const result = await servicePost<BackfillEnvelope>(`/v1/session/${encodeURIComponent(id)}/backfill`,
      { scope: 'own', mode: 'recent', trigger: 'panel-open' });
    if (seq !== postSeq || id !== sessionId) return; // superseded selection/clear
    if (!result.ok) showError(result.error.code);
    else if (result.data?.job?.jobId) {
      trackJob({ seq, job: result.data.job, sessionId: id, scope: 'own', hostAnnounced: true });
    }
    await loadSessions(false);
    await refresh();
  } catch (error) {
    if (seq === postSeq) showError(transportFailure(error).error.code);
  }
}

async function cancelBackfill(): Promise<void> {
  if (!sessionId) return;
  try {
    const result = await servicePost(`/v1/session/${encodeURIComponent(sessionId)}/backfill/cancel`, { scope });
    if (!result.ok) showError(result.error.code);
  } catch (error) {
    showError(transportFailure(error).error.code);
  }
  await refresh();
}

onServiceEvent(() => { void refresh(); });

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopPolling(true); // refresh exactly once on hidden-stop
  else if (!cleared && tracked && !TERMINAL.has(tracked.job.state)) {
    void refresh();
    startPolling(tracked);
  }
});
window.addEventListener('pagehide', () => stopPolling(false));
window.addEventListener('beforeunload', () => stopPolling(false));

host.onReady((ctx) => {
  applyHostReady(ctx, document.documentElement); // every snapshot, no remount
  const nextLocale = (ctx as any).locale ?? (ctx as any).language ?? undefined;
  if (nextLocale && nextLocale !== locale) { locale = nextLocale; setLocale(locale); render(); }
  hostTokens = readHostTokens(ctx); // optional 2.8 cumulative cross-check
  hostSessionId = sessionIdFrom(ctx); // the chat the host selected, independent of the picker
  const isPage = (ctx as any).surface === 'page' || document.documentElement.dataset.ocSurface === 'page';
  container.classList.toggle('oc-full', isPage);
  // A theme/locale snapshot repeats the same host session: never let it
  // override a chat the user selected in the historical picker.
  if (hostSessionId && hostSessionId !== appliedHostSessionId) {
    appliedHostSessionId = hostSessionId;
    sessionId = hostSessionId;
    postSeq += 1; tracked = null; stopPolling(false);
    // Exactly one automatic recent request per genuine host selection.
    void announceCurrent(hostSessionId);
  }
  void loadSessions(false).then(() => {
    if (!sessionId && sessionPage.items.length > 0) sessionId = sessionPage.items[0].sessionId;
    return refresh();
  });
  void settings.refresh();
});

// Exposed for focused happy-dom tests without depending on private host internals.
export const __panelTest = {
  setHostTokens(tokens: HostTokens | null, hostSession: string | null): void {
    hostTokens = tokens; hostSessionId = hostSession; render();
  },
  getCached(): SummaryDTO | null { return cached; },
  getBusy(): boolean { return busy; },
  getTrackedJob(): JobDTO | null { return trackedJob(); },
  getPolling(): boolean { return pollTimer !== null; },
  setScope(next: Scope): void {
    scope = next; treePage = null;
    const hostJob = tracked?.hostAnnounced && tracked.scope === 'own'
      && tracked.job.mode === 'recent' && tracked.job.trigger === 'panel-open';
    if (tracked && !hostJob) { postSeq += 1; tracked = null; stopPolling(false); }
    void refresh();
  },
  select(id: string): void { sessionId = id; treePage = null; postSeq += 1; tracked = null; stopPolling(false); void refresh(); },
  manualBackfill(mode: 'recent' | 'full'): void { void startBackfill(mode); }
};

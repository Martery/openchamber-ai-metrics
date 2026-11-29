import { createServer } from 'node:http';
import { readEnv } from './env';
import { bearerOk } from './auth';
import { Store } from './store';
import { OpenCodeClient } from './opencode';
import { SourceState } from './source';
import { LiveCapture } from './live';
import { Reconciler } from './reconcile';
import { Emitter } from './emit';
import { Backfill } from './backfill';
import { handleApi, type ApiContext } from './api';
import { readBody } from './auth';
import { resolveSourceAndResync, resolveWithBackoff, ignoreCaptureState, type ResolutionContext } from './source-resolution';
import { fail } from '../shared/contracts';
import { collectTree } from '../shared/tree';

const startedAt = Date.now();

function writeJson(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

async function start(): Promise<void> {
  const env = readEnv();
  let store: Store | null = null;
  let source: SourceState | null = null;
  let live: LiveCapture | null = null;
  let reconcile: Reconciler | null = null;
  let backfill: Backfill | null = null;
  let runResolution: (caller: 'startup' | 'clear' | 'reconnect') => Promise<boolean> = async () => false;
  let localReady = false;
  let localBindMs: number | null = null;
  let storageReadyMs: number | null = null;
  let captureState = 'starting_local';

  const server = createServer((req, res) => {
    if (!bearerOk(req, env.token)) {
      writeJson(res, 401, fail('UNAUTHORIZED', 'Authorization required.', false));
      return;
    }
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${env.port}`);
    if (url.pathname === '/health') {
      if (!localReady) {
        writeJson(res, 503, fail('LOCAL_FAILURE', 'Storage is not ready yet.', true));
        return;
      }
      writeJson(res, 200, { ok: true, version: '1.0.0' });
      return;
    }
    if (!localReady) {
      writeJson(res, 503, fail('LOCAL_FAILURE', 'Storage is not ready yet.', true));
      return;
    }
    const handle = (body?: unknown): void => {
      const ctx: ApiContext = {
        store: store!, source: source!, live: live!, backfill: backfill!,
        localReady, localBindMs, storageReadyMs, captureState,
        rerunResolution: () => { void runResolution('clear'); }
      };
      const result = handleApi(req.method ?? 'GET', url.pathname, url.searchParams, ctx, body);
      const status = result.ok && url.pathname.endsWith('/backfill') && req.method === 'POST' ? 202 : (result.ok ? 200 : 400);
      writeJson(res, status, result);
    };
    if (req.method === 'POST' || req.method === 'PUT') {
      readBody(req, handle, (code) => {
        const status = code === 'TOO_LARGE' ? 413 : 400;
        const message = code === 'TOO_LARGE' ? 'Request body too large.' : 'Request body must be valid JSON.';
        writeJson(res, status, fail(code, message, false));
      });
    } else handle();
  });

  await new Promise<void>((resolve) => server.listen(env.port, '127.0.0.1', resolve));
  localBindMs = Date.now() - startedAt;

  // Storage initialization happens after the loopback bind; /health stays 503 until it completes.
  try {
    store = new Store(env.dataDir);
    localReady = true;
    storageReadyMs = Date.now() - startedAt;
    captureState = 'resolving_source';
  } catch {
    process.exitCode = 1;
    server.close();
    return;
  }

  source = new SourceState(store);
  const client = new OpenCodeClient(env.opencodeUrl, env.token);
  const emitter = new Emitter(env, (sessionId) => {
    const nodes = store!.allSessions(true).map((snapshot) => ({
      id: snapshot.sessionId, parentId: snapshot.parentId,
      archived: !!snapshot.archived, deleted: !!snapshot.deleted
    }));
    return collectTree(sessionId, nodes, true).rootId;
  }, (_sessionId) => store!.aggregateVersion('global'));
  let resyncDone = false;
  let resolutionPending = false;
  let resolutionOrigin: 'startup' | 'clear' | 'reconnect' = 'startup';
  let stickyFailure = false;
  let scheduledOrigin: 'startup' | 'clear' | 'reconnect' | null = null;
  let resolutionTimer: ReturnType<typeof setTimeout> | null = null;
  let resolutionBackoffMs = 1000;
  const scheduleResolutionRetry = (): void => {
    if (resolutionTimer || !resolutionPending) return;
    // The origin is captured once for this scheduled retry: a concurrent
    // reconnect cannot replace a pending startup/clear failure mode.
    if (scheduledOrigin === null) scheduledOrigin = resolutionOrigin;
    const delay = resolutionBackoffMs;
    resolutionBackoffMs = Math.min(resolutionBackoffMs * 2, 30_000);
    resolutionTimer = setTimeout(() => {
      resolutionTimer = null;
      const origin = scheduledOrigin ?? resolutionOrigin;
      scheduledOrigin = null;
      retryResolutionNow(origin);
    }, delay);
    resolutionTimer.unref?.();
  };
  const maybeLive = (): void => {
    if (resyncDone && captureState !== 'permission_required' && captureState !== 'history_only'
      && captureState !== 'source_failure' && live?.readyForLive) captureState = 'live';
  };
  const onChanged = (sessionId: string): void => {
    live?.markProcessed(sessionId);
    emitter.hint(sessionId, store!.aggregateVersion(sessionId));
    maybeLive();
  };
  const permissionFailure = (): void => {
    captureState = 'permission_required';
    live?.stop(); // close the existing SSE; no further reads or retries
  };
  reconcile = new Reconciler(client, store, source, onChanged, permissionFailure);
  backfill = new Backfill(client, store, source, onChanged, permissionFailure, () => live?.dirtySessions ?? []);
  live = new LiveCapture(client, store, source, {
    onSessionChanged: onChanged,
    onReconcile: (sessionId) => reconcile!.schedule(sessionId),
    onFirstCommit: () => { maybeLive(); },
    onCaptureState: (state) => {
      // While source identity is unresolved, ignore non-recovery callbacks
      // (e.g. reconnecting) so a healthy stream cannot clear sticky failure.
      if (ignoreCaptureState(captureState, state, resolutionPending)) return;
      if (state === 'history_only') captureState = 'history_only';
      else if (captureState !== 'history_only') captureState = state;
    },
    onResync: () => { live!.lastResyncAt = Date.now(); },
    onPermissionRequired: (state) => {
      captureState = state; // cached metrics remain visible; no reconnect retries
      live?.stop(); // close the stream opened before the permission failure
    },
    onReconnectResolve: async () => {
      // Reconnect backoff keeps retrying generation-checked resolution even
      // after a bounded cycle was exhausted, but a sticky startup/clear failure
      // origin is preserved so it cannot be downgraded to reconnecting/catching_up.
      const caller = stickyFailure ? (scheduledOrigin ?? resolutionOrigin) : 'reconnect';
      const ok = await runResolution(caller);
      if (ok) { resolutionPending = false; maybeLive(); }
      return ok;
    }
  });

  const resolutionContext = (): ResolutionContext => ({
    client, store: store!, source: source!, live: live!, backfill: backfill!, reconcile: reconcile!,
    setCaptureState: (state) => {
      // A sticky startup/clear failure stays visible across scheduled retries;
      // resolution progress must not clear it until a current-generation success.
      if (stickyFailure && state === 'resolving_source') return;
      captureState = state;
    }
  });

  const applyResolutionOutcome = (outcome: Awaited<ReturnType<typeof resolveSourceAndResync>>, caller: 'startup' | 'clear' | 'reconnect'): boolean => {
    if (outcome.ok) {
      resolutionPending = false;
      stickyFailure = false;
      scheduledOrigin = null;
      if (resolutionTimer) { clearTimeout(resolutionTimer); resolutionTimer = null; }
      resolutionBackoffMs = 1000;
      resyncDone = true;
      // Only a successful generation-checked resolution clears sticky failure.
      if (captureState === 'source_failure') captureState = 'catching_up';
      maybeLive();
      return true;
    }
    if (outcome.kind === 'permission' || outcome.kind === 'unsupported') return false;
    resyncDone = false;
    resolutionPending = true; // recurring retry, including after backoff exhaustion
    scheduleResolutionRetry();
    // Startup/clear failures stay sticky; a reconnect-originated failure keeps
    // its backoff state unless a sticky source failure was already in force.
    if (caller === 'reconnect' && !stickyFailure && captureState !== 'source_failure') {
      captureState = (live as any)?.streamReady ? 'catching_up' : 'reconnecting';
      return false;
    }
    stickyFailure = true;
    captureState = 'source_failure';
    return false;
  };

  runResolution = async (caller) => {
    // A concurrent reconnect must not replace a pending startup/clear origin.
    if (!stickyFailure || caller !== 'reconnect') resolutionOrigin = caller;
    const { outcome } = await resolveWithBackoff(resolutionContext());
    return applyResolutionOutcome(outcome, caller);
  };

  // Scheduled retries preserve the originating failure mode so startup/clear
  // retries cannot downgrade sticky source_failure into catching_up/live.
  const retryResolutionNow = (origin: 'startup' | 'clear' | 'reconnect'): void => {
    void resolveSourceAndResync(resolutionContext()).then((outcome) => applyResolutionOutcome(outcome, origin));
  };

  // Start the filtered stream before the initial resolution.
  captureState = 'catching_up';
  live!.pauseFrames();
  live.start();
  const resolved = await runResolution('startup');
  if (resolved) backfill!.resumeOnStartup();

  const shutdown = (): void => {
    if (resolutionTimer) { clearTimeout(resolutionTimer); resolutionTimer = null; }
    scheduledOrigin = null;
    captureState = 'stopped';
    live?.stop();
    reconcile?.stop();
    server.close(() => {
      store?.close();
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

void start().catch(() => { process.exitCode = 1; });

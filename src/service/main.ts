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
import { normalizeSession } from './schemas';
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
        localReady, localBindMs, storageReadyMs, captureState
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
  const maybeLive = (): void => {
    // Only a committed live final step sets LiveCapture.firstCommitSeen;
    // backfill/discovery/reconcile commits never satisfy this gate.
    if (resyncDone && captureState !== 'permission_required' && captureState !== 'history_only'
      && live?.readyForLive) captureState = 'live';
  };
  const onChanged = (sessionId: string): void => {
    live?.markResynced(sessionId);
    emitter.hint(sessionId, store!.aggregateVersion(sessionId));
    maybeLive();
  };
  const permissionFailure = (): void => {
    captureState = 'permission_required';
    live?.stop(); // close the existing SSE; no further reads or retries
  };
  reconcile = new Reconciler(client, store, source, onChanged, permissionFailure);
  backfill = new Backfill(client, store, source, onChanged, permissionFailure);
  live = new LiveCapture(client, store, source, {
    onSessionChanged: onChanged,
    onReconcile: (sessionId) => reconcile!.schedule(sessionId),
    onFirstCommit: () => { maybeLive(); },
    onCaptureState: (state) => {
      // Allow live → reconnecting → catching_up → live, plus history-only.
      if (state === 'history_only') captureState = 'history_only';
      else if (captureState !== 'history_only') captureState = state;
    },
    onResync: () => { live!.lastResyncAt = Date.now(); },
    onPermissionRequired: (state) => {
      captureState = state; // cached metrics remain visible; no reconnect retries
      live?.stop(); // close the stream opened before the permission failure
    }
  });

  // Start the filtered stream before the initial resync; go live only after a
  // generation-checked commit from that stream has been applied.
  captureState = 'catching_up';
  // No SSE frame may commit until the initial source identity is resolved.
  live!.pauseFrames();
  live.start();
  try {
    const resolutionGeneration = source.capture();
    const page = await client.get<{ data?: unknown[] }>('/api/session?parentID=null&order=desc&limit=100');
    if (!source.isValid(resolutionGeneration)) throw new Error('stale resolution');
    const sessions = Array.isArray(page?.data) ? page.data : [];
    const rotated = source.registerStable(
      sessions.map((value) => normalizeSession(value)?.id).filter((id): id is string => !!id),
      sessions.map((value) => normalizeSession(value)?.projectId).filter((id): id is string => !!id)
    );
    if (rotated) {
      // Old-source work can no longer commit: retire jobs/chains and rebuild
      // the stream under the new namespace before accepting new frames.
      backfill!.cancelAll();
      reconcile!.stop();
      resyncDone = false;
      live!.restartForSourceRotation();
      live!.completeInitialResync();
      resyncDone = true;
    }
    live.lastResyncAt = Date.now();
    resyncDone = true;
    maybeLive();
    live!.completeInitialResync();
    // Only now may buffered frames be applied; old-source frames are dropped
    // by handleFrame's generation/source guards after a rotation.
    live!.resumeFrames();
    backfill!.resumeOnStartup();
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'PERMISSION_REQUIRED') {
      // Permission failure is not an optional-route degradation: stop reads,
      // keep cached data and never fall back to history-only or reconnect.
      source.blockReads();
      captureState = 'permission_required';
      live!.stop();
    } else {
      captureState = 'history_only';
      live!.resumeFrames();
    }
  }

  const shutdown = (): void => {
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

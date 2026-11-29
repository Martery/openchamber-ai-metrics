import type { OpenCodeClient } from './opencode';
import type { Store } from './store';
import type { SourceState } from './source';
import type { LiveCapture } from './live';
import type { Backfill } from './backfill';
import type { Reconciler } from './reconcile';
import { decodeSessionPage } from './decode';
import { normalizeSession } from './schemas';

export type ResolutionOutcome =
  | { ok: true; rotated: boolean }
  | { ok: false; kind: 'permission' | 'unsupported' | 'source_failure' | 'stale' };

export type ResolutionContext = {
  client: OpenCodeClient;
  store: Store;
  source: SourceState;
  live: LiveCapture;
  backfill: Backfill;
  reconcile: Reconciler;
  setCaptureState: (state: string) => void;
};

const transientCodes = new Set([
  'SOURCE_UNAVAILABLE', 'RATE_LIMITED', 'NETWORK_ERROR', 'JSON_INACTIVITY',
  'ABORTED', 'REDIRECT_REFUSED', 'TRANSFER_CAP_EXCEEDED', 'CAP_EXCEEDED'
]);

/**
 * The single generation-checked source-resolution/startup-resync routine.
 * Startup, confirmed clear and reconnect all call this; none may call
 * LiveCapture.completeInitialResync() directly.
 */
export async function resolveSourceAndResync(ctx: ResolutionContext): Promise<ResolutionOutcome> {
  const { client, source, live, backfill, reconcile, setCaptureState } = ctx;
  const generation = source.capture();
  setCaptureState('resolving_source');
  live.pauseFrames();
  try {
    const page = await client.get<unknown>('/api/session?parentID=null&order=desc&limit=100');
    if (!source.isValid(generation)) return { ok: false, kind: 'stale' };
    const decoded = decodeSessionPage(page);
    const sessions = decoded.items.map((item) => normalizeSession(item)?.id).filter((id): id is string => !!id);
    const projects = decoded.items.map((item) => normalizeSession(item)?.projectId).filter((id): id is string => !!id);
    const rotated = source.registerStable(sessions, projects);
    if (rotated) {
      backfill.cancelAll();
      reconcile.stop();
      live.restartForSourceRotation();
    }
    // Only after a current-generation resolution may readiness be satisfied.
    live.setSourceResolutionGeneration(source.capture());
    live.lastResyncAt = Date.now();
    live.completeInitialResync();
    live.resumeFrames();
    return { ok: true, rotated };
  } catch (error) {
    const code = (error as { code?: string } | null)?.code ?? '';
    const status = (error as { status?: number } | null)?.status;
    if (code === 'PERMISSION_REQUIRED' || status === 401 || status === 403) {
      source.blockReads();
      setCaptureState('permission_required');
      live.stop();
      return { ok: false, kind: 'permission' };
    }
    // Unsupported session listing/event route or filter refusal is the only
    // non-permission case that legitimately degrades to history-only.
    if (status === 404 || status === 405 || status === 501) {
      setCaptureState('history_only');
      live.resumeFrames();
      return { ok: false, kind: 'unsupported' };
    }
    if (code === 'INVALID_RESPONSE' || transientCodes.has(code)) return { ok: false, kind: 'source_failure' };
    return { ok: false, kind: 'source_failure' };
  }
}

/** While resolution is pending, only resolution progress and authoritative
 * permission/history-only states may update capture state. */
export function ignoreCaptureState(current: string, next: string, pending = false): boolean {
  return (current === 'source_failure' || pending)
    && !['resolving_source', 'history_only', 'permission_required'].includes(next);
}

/** Retry the generation-checked resolution itself, not a completion shortcut. */
export async function resolveWithBackoff(
  ctx: ResolutionContext,
  delays: number[] = [100, 200, 400, 800, 1600, 3000]
): Promise<{ outcome: ResolutionOutcome; attempts: number }> {
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const outcome = await resolveSourceAndResync(ctx);
    if (outcome.ok || outcome.kind === 'permission' || outcome.kind === 'unsupported') {
      return { outcome, attempts };
    }
    const delay = delays[attempts - 1];
    if (delay === undefined) return { outcome, attempts };
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

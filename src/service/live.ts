import type { OpenCodeClient } from './opencode';
import type { Store, SessionSnapshot } from './store';
import { hashFields } from './store';
import type { StepMetrics, StepOutcome } from '../shared/contracts';
import type { SourceState } from './source';
import { normalizeEvent, normalizeMessage, normalizeSession, type NormalizedEvent } from './schemas';
import { extractMessageExtras, extractStep, extractTools, sessionSnapshot } from './ingest';
import { MAX_TRANSFER_BYTES, TRANSPORT_ERRORS, OpenCodeError, classifyTransportError } from './opencode';
import { decodeSessionDetail, decodeMessageDetail, decodeMessagePage } from './decode';

let fallbackLocalNonce = 0;
const MAX_COMPLETED_READS = 512;
const MAX_PAUSED_FRAMES = 256;

export const FILTER_TYPES = [
  'session.created', 'session.deleted', 'session.archived', 'session.unarchived',
  'session.agent.selected', 'session.model.selected',
  'session.execution.started', 'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
  'session.step.started', 'session.step.first-token', 'session.step.streamed', 'session.step.ended', 'session.step.failed',
  'session.tool.called', 'session.tool.success', 'session.tool.failed',
  'session.retry.scheduled', 'session.compaction.ended', 'session.usage.updated',
  'session.status', 'session.idle'
];

/** Minimal fallback subset: never empty, never unfiltered. */
export const FALLBACK_TYPES = [
  'session.step.started', 'session.step.ended', 'session.step.failed',
  'session.execution.started', 'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
  'session.retry.scheduled', 'session.created', 'session.deleted', 'session.archived', 'session.unarchived',
  'session.compaction.ended', 'session.usage.updated', 'session.status', 'session.idle'
];

const RECONCILE_TYPES = new Set(['session.usage.updated', 'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted']);
const EXECUTION_ACTIVITY_TYPES = new Set([
  'session.execution.started', 'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'
]);
const FINAL_STEP_TYPES = new Set(['session.step.ended', 'session.step.failed']);
const LIFECYCLE_TYPES = new Set(['session.created', 'session.deleted', 'session.archived', 'session.unarchived']);
const LIVE_EVENT_TYPES = new Set([
  'session.retry.scheduled', 'session.execution.failed', 'session.execution.interrupted', 'session.execution.succeeded'
]);

export type LiveHooks = {
  onSessionChanged: (sessionId: string) => void;
  onReconcile: (sessionId: string) => void;
  onFirstCommit?: (sessionId: string) => void;
  onCaptureState?: (state: string) => void;
  onResync?: () => void;
  onPermissionRequired?: (state: string) => void;
  /** Reconnect must rerun generation-checked source resolution before completing resync. */
  onReconnectResolve?: () => Promise<boolean>;
};

export class LiveCapture {
  private controller: AbortController | null = null;
  private running = false;
  private retries = 0;
  /** One entry per source/session/message, tagged with the generation that started it. */
  private readonly inFlight = new Map<string, { generation: number; promise: Promise<void> }>();
  /** Bounded LRU dedupe: a completed final-message step is not fetched again, regardless of generation. */
  private readonly completedReads = new Set<string>();

  private markReadCompleted(key: string): void {
    this.completedReads.add(key);
    if (this.completedReads.size > MAX_COMPLETED_READS) {
      const oldest = this.completedReads.values().next().value;
      if (oldest !== undefined) this.completedReads.delete(oldest);
    }
  }
  private readonly backoff = [1000, 2000, 4000, 8000, 30000];
  private firstCommitSeen = false;
  /** Set only by the shared generation-checked resolution routine. */
  private sourceResolutionGeneration: number | null = null;
  private streamReady = false;
  private resyncComplete = false;
  private readonly watched = new Map<string, number>();
  private readonly dirty = new Set<string>();
  private readonly resyncRequired = new Set<string>();
  private readonly lastSafety = new Map<string, number>();
  private readonly MAX_DIRTY = 256;
  private readonly reconnectTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly resyncTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly resyncRetryCounts = new Map<string, number>();
  /** Persisted per-instance identity plus sequence for ID-less, time-less events. */
  private readonly localNonce: number;
  private observationSeq = 0;
  private readAbort: AbortController | null = null;
  private safetyTimer: ReturnType<typeof setInterval> | null = null;
  private filterTypes: string[] = [...FILTER_TYPES];
  private historyOnly = false;
  eventGapCount = 0;
  lastEventAt: number | null = null;
  lastResyncAt: number | null = null;

  /** Frames received before initial source resolution are held, never applied. */
  private framesPaused = false;
  private readonly pausedFrames: Array<{ frame: string; generation: number; sourceId: string }> = [];
  private readonly inactivityMs: number;
  private readonly maxTransferBytes: number;

  constructor(
    private client: OpenCodeClient,
    private store: Store,
    private source: SourceState,
    private hooks: LiveHooks,
    options: { inactivityMs?: number; maxTransferBytes?: number } = {}
  ) {
    this.inactivityMs = options.inactivityMs ?? 20_000;
    this.maxTransferBytes = options.maxTransferBytes ?? MAX_TRANSFER_BYTES;
    this.localNonce = typeof store.allocateLocalNonce === 'function'
      ? store.allocateLocalNonce() : ++fallbackLocalNonce;
  }

  get isRunning(): boolean { return this.running; }
  /** Explicit readiness gate: live requires an established stream AND completed resync. */
  get readyForLive(): boolean {
    return this.running
      && this.sourceResolutionGeneration === this.source.capture()
      && this.streamReady
      && this.resyncComplete
      && this.resyncRequired.size === 0
      && !this.source.readBlocked
      && !this.historyOnly;
  }

  /** Called only by the shared resolution routine after a current-generation success. */
  setSourceResolutionGeneration(generation: number): void {
    this.sourceResolutionGeneration = generation;
  }
  get queueDepth(): number { return this.dirty.size; }
  get dirtySessions(): string[] { return [...this.dirty]; }
  get watchedSessions(): string[] { return [...this.watched.keys()]; }
  get captureMode(): string { return this.source.readBlocked ? 'permission_required' : this.historyOnly ? 'history_only' : 'live'; }
  get permissionRequired(): boolean { return this.source.readBlocked; }
  get resyncSessions(): string[] { return [...this.resyncRequired]; }

  /** Panel requests renew a 10-minute lease; expired leases stop safety reconciliation. */
  watch(sessionId: string): void {
    this.watched.set(sessionId, Date.now() + 10 * 60_000);
  }

  private markDirty(sessionId: string): void {
    if (this.dirty.size >= this.MAX_DIRTY) {
      this.resyncRequired.add(sessionId);
      return;
    }
    this.dirty.add(sessionId);
  }

  private safetyReconciliation(): void {
    const now = Date.now();
    for (const [sessionId, expiresAt] of this.watched) {
      if (expiresAt <= now) { this.watched.delete(sessionId); continue; }
      if (now - (this.lastSafety.get(sessionId) ?? 0) < 60_000) continue;
      this.lastSafety.set(sessionId, now);
      this.hooks.onReconcile(sessionId);
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.safetyTimer = setInterval(() => this.safetyReconciliation(), 30_000);
    this.safetyTimer.unref?.();
    void this.connect();
  }

  stop(): void {
    this.running = false;
    this.streamReady = false;
    this.resyncComplete = false;
    this.firstCommitSeen = false;
    this.sourceResolutionGeneration = null;
    if (this.safetyTimer) clearInterval(this.safetyTimer);
    this.safetyTimer = null;
    for (const timer of this.reconnectTimers) clearTimeout(timer);
    this.reconnectTimers.clear();
    for (const timer of this.resyncTimers) clearTimeout(timer);
    this.resyncTimers.clear();
    this.readAbort?.abort();
    this.readAbort = null;
    this.controller?.abort();
    this.controller = null;
  }

  /** Hold frames until the initial source resolution is committed. */
  pauseFrames(): void { this.framesPaused = true; }

  /** Apply buffered frames only if their captured source/generation is still current. */
  resumeFrames(): void {
    this.framesPaused = false;
    const buffered = this.pausedFrames.splice(0, this.pausedFrames.length);
    for (const item of buffered) void this.handleFrame(item.frame, item.generation, item.sourceId);
  }

  /** Drop the old stream/readers and re-establish the SSE subscription after a namespace rotation. */
  restartForSourceRotation(): void {
    this.stop();
    this.historyOnly = false;
    this.filterTypes = [...FILTER_TYPES];
    this.completedReads.clear();
    // Old-source buffered frames can never be applied after rotation.
    this.pausedFrames.length = 0;
    this.clearRotationState();
    this.start();
  }

  /** Remove all source-scoped transient state so nothing from the old namespace survives. */
  clearRotationState(): void {
    this.dirty.clear();
    this.resyncRequired.clear();
    this.watched.clear();
    this.lastSafety.clear();
    this.resyncRetryCounts.clear();
    this.inFlight.clear();
    this.lastEventAt = null;
    this.eventGapCount = 0;
    this.firstCommitSeen = false;
    this.sourceResolutionGeneration = null;
    this.retries = 0;
  }

  completeInitialResync(): void {
    this.resyncComplete = true;
    this.emitState();
  }

  markResynced(sessionId: string): void {
    this.resyncRequired.delete(sessionId);
    this.dirty.delete(sessionId);
    this.resyncRetryCounts.delete(sessionId);
  }

  /** Ordinary commits may clear the dirty flag, never resync ownership. */
  markProcessed(sessionId: string): void {
    this.dirty.delete(sessionId);
    this.resyncRetryCounts.delete(sessionId);
  }

  private emitState(): void {
    if (!this.running) return;
    if (this.historyOnly) this.hooks.onCaptureState?.('history_only');
    else if (!this.resyncComplete && !this.streamReady) this.hooks.onCaptureState?.('reconnecting');
    else if (!this.readyForLive) this.hooks.onCaptureState?.('catching_up');
    else this.hooks.onCaptureState?.('live');
  }

  resetAfterClear(): void {
    this.streamReady = false;
    this.resyncComplete = false;
    this.firstCommitSeen = false;
    this.historyOnly = false;
    this.filterTypes = [...FILTER_TYPES];
    this.sourceResolutionGeneration = null;
    this.completedReads.clear();
    this.inFlight.clear();
    this.dirty.clear();
    this.resyncRequired.clear();
    this.watched.clear();
    this.lastSafety.clear();
    this.resyncRetryCounts.clear();
    for (const timer of this.resyncTimers) clearTimeout(timer);
    this.resyncTimers.clear();
    this.readAbort?.abort();
    this.readAbort = null;
    this.hooks.onCaptureState?.('catching_up');
  }

  private scheduleReconnect(): void {
    if (!this.running || this.historyOnly) return;
    const base = this.backoff[Math.min(this.retries, this.backoff.length - 1)];
    const delay = base + Math.floor(Math.random() * 250); // jitter
    this.retries += 1;
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(timer);
      if (this.running && !this.source.readBlocked) void this.connect();
    }, delay);
    timer.unref?.();
    this.reconnectTimers.add(timer);
  }

  private async connect(): Promise<void> {
    if (this.historyOnly || this.source.readBlocked) return;
    const generation = this.source.capture();
    const sourceId = this.source.sourceId;
    const readAbort = new AbortController();
    this.readAbort = readAbort;
    const controller = new AbortController();
    this.controller = controller;
    const releaseSlot = await this.client.acquireSlot();
    const openStream = async (types: string[]): Promise<Response> => {
      const query = types.map((type) => `types=${encodeURIComponent(type)}`).join('&');
      let headerTimedOut = false;
      const headerTimer = setTimeout(() => { headerTimedOut = true; controller.abort(); }, this.inactivityMs);
      try {
        return await fetch(new URL(`/api/event?${query}`, this.client.baseUrl.replace(/\/+$/, '') + '/').href, {
          headers: { Authorization: `Bearer ${this.client.token}`, Accept: 'text/event-stream' },
          redirect: 'error',
          signal: controller.signal
        });
      } catch (error) {
        if (headerTimedOut) throw new OpenCodeError(TRANSPORT_ERRORS.SSE_HEADER_INACTIVITY);
        if (controller.signal.aborted) throw new OpenCodeError(TRANSPORT_ERRORS.ABORT);
        const classified = classifyTransportError(error);
        if (classified) throw new OpenCodeError(classified);
        throw error;
      } finally { clearTimeout(headerTimer); }
    };
    const unsupportedStream = (): void => {
      // Unsupported route/method (404/405/501) or refused filter: history-only
      // with no stream and no unfiltered retry.
      this.historyOnly = true;
      this.streamReady = false;
      this.hooks.onCaptureState?.('history_only');
    };
    try {
      let response = await openStream(this.filterTypes);
      if (response.status === 401 || response.status === 403) {
        this.source.blockReads();
        this.hooks.onPermissionRequired?.('permission_required');
        return;
      }
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        unsupportedStream();
        return;
      }
      // Only a 400 filter rejection negotiates the fallback subset.
      if (response.status === 400 && this.filterTypes.join(',') !== FALLBACK_TYPES.join(',')) {
        this.filterTypes = [...FALLBACK_TYPES];
        response = await openStream(this.filterTypes);
        if (response.status === 401 || response.status === 403) {
          this.source.blockReads();
          this.hooks.onPermissionRequired?.('permission_required');
          return;
        }
        if (response.status === 404 || response.status === 405 || response.status === 501) {
          unsupportedStream();
          return;
        }
      }
      if (response.status === 400) {
        // All filtered streams refused: history-only, never an unfiltered subscription.
        unsupportedStream();
        return;
      }
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        unsupportedStream();
        return;
      }
      if (!response.ok) throw new OpenCodeError(`SSE_${response.status}`);
      this.streamReady = true;
      if (this.resyncComplete) await new Promise((resolve) => setTimeout(resolve, 75)); // visible catching_up → live
      this.emitState();
      this.retries = 0;
      const reader = response.body?.getReader();
      if (!reader) throw new Error('SSE_NO_BODY');
      const decoder = new TextDecoder();
      let buffer = '';
      let bytes = 0;
      let gap = false;
      // One resettable inactivity timer: reset on every incoming chunk, cleared exactly once.
      let idle: ReturnType<typeof setTimeout> | undefined;
      let idleReject: ((error: Error) => void) | null = null;
      const idlePromise = new Promise<never>((_, reject) => { idleReject = reject; });
      const resetIdle = (): void => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => idleReject?.(new OpenCodeError(TRANSPORT_ERRORS.SSE_INACTIVITY)), this.inactivityMs);
      };
      resetIdle();
      try {
        while (this.running) {
          const { value, done } = await Promise.race([reader.read(), idlePromise]);
          if (done) { gap = true; break; }
          resetIdle();
          bytes += value.byteLength;
          if (bytes > this.maxTransferBytes) { gap = true; break; } // cumulative cap: reconnect
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? '';
          for (const frame of frames) this.enqueueFrame(frame, generation, sourceId);
        }
      } finally {
        if (idle) clearTimeout(idle);
        await reader.cancel().catch(() => {});
      }
      if (gap && this.running) await this.recoverFromGap();
    } catch {
      if (this.running) await this.recoverFromGap();
    } finally {
      releaseSlot();
      if (this.controller === controller) this.controller = null;
      if (this.running) this.scheduleReconnect();
    }
  }

  private async recoverFromGap(): Promise<void> {
    if (!this.running || this.source.readBlocked) return;
    this.eventGapCount += 1;
    this.readAbort?.abort(); // abort stale in-flight JSON reads
    this.readAbort = null;
    try { if (typeof this.source.bump === 'function') this.source.bump(); } // stale batches must not commit
    catch { return; } // store already closed during teardown
    this.streamReady = false;
    this.resyncComplete = false;
    this.emitState(); // reconnecting (held briefly so services can observe the transition)
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Reconnect must rerun generation-checked source resolution before any
    // resync completion can satisfy readiness. A transient failure keeps the
    // capture in reconnecting/catching_up and schedules backoff via the caller.
    if (this.hooks.onReconnectResolve && !(await this.hooks.onReconnectResolve())) {
      // The connect loop's finally schedules reconnect backoff; do not complete resync.
      return;
    }
    for (const sessionId of this.watched.keys()) this.resyncRequired.add(sessionId);
    for (const sessionId of this.dirty) this.resyncRequired.add(sessionId);
    const captured = this.source.capture();
    const resyncAbort = new AbortController(); // fresh controller for resync reads
    let allCommitted = true;
    for (const sessionId of [...this.resyncRequired]) {
      const committed = await this.resyncTail(sessionId, captured, resyncAbort.signal);
      this.hooks.onReconcile(sessionId);
      if (!committed || !this.source.isValid(captured)) {
        allCommitted = false;
        this.scheduleResyncRetry(sessionId);
      }
    }
    if (allCommitted && this.resyncRequired.size === 0) {
      this.resyncComplete = true;
      this.lastResyncAt = Date.now();
      this.hooks.onResync?.();
      this.emitState(); // catching_up until the new stream is ready, then live
    }
    // A failed resync leaves lastResyncAt unchanged and never emits catching_up/live.
  }

  /** Bounded automatic retry for a failed resync; each attempt uses a fresh generation/signal. */
  private scheduleResyncRetry(sessionId: string): void {
    const attempts = this.resyncRetryCounts.get(sessionId) ?? 0;
    if (attempts >= 5 || !this.running || this.source.readBlocked) return; // no retry on permission failure
    this.resyncRetryCounts.set(sessionId, attempts + 1);
    const delay = Math.min(250 * (attempts + 1), 2000);
    const timer = setTimeout(async () => {
      this.resyncTimers.delete(timer);
      if (!this.running || this.source.readBlocked) return;
      const generation = this.source.capture();
      const ok = await this.resyncTail(sessionId, generation, new AbortController().signal);
      this.hooks.onReconcile(sessionId);
      if (ok && this.source.isValid(generation) && this.resyncRequired.size === 0) {
        this.resyncComplete = true;
        this.lastResyncAt = Date.now();
        this.hooks.onResync?.();
        this.emitState();
      } else {
        this.scheduleResyncRetry(sessionId);
      }
    }, delay);
    timer.unref?.();
    this.resyncTimers.add(timer);
  }

  /** Generation-checked, paginated tail resync; clears resyncRequired only after a committed batch. */
  private async resyncTail(sessionId: string, generation: number, signal: AbortSignal): Promise<boolean> {
    let committedAny = false;
    // Accumulate extras across pages; a page may carry only user/compaction/retry data.
    const extras: import('./store').BackfillExtras = { users: [], compactions: [], retries: [] };
    const activityTimes: number[] = [];
    try {
      let cursor: string | null = null;
      const seenCursors = new Set<string>();
      for (;;) {
        if (this.source.readBlocked) return false; // permission failure: stop resync pages
        type TailPage = { data?: unknown[]; cursor?: { next?: string | null } };
        const route: string = cursor
          ? `/api/session/${encodeURIComponent(sessionId)}/message?cursor=${encodeURIComponent(cursor)}&limit=50`
          : `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=50`;
        const result = decodeMessagePage(await this.client.get<unknown>(route, signal));
        if (!this.source.isValid(generation)) return false;
        const rows = result.data;
        const extracted: Array<{ step: NonNullable<ReturnType<typeof extractStep>>; tools: ReturnType<typeof extractTools> }> = [];
        let reachedKnownBoundary = false;
        for (const value of rows) {
          const message = normalizeMessage(value);
          if (!message) continue;
          // Real activity only from user/assistant messages; compaction, system
          // and synthetic roles never advance activity_at.
          const realActivity = message.role === 'user' || message.role === 'assistant';
          if (realActivity && message.timing.created !== null) activityTimes.push(message.timing.created);
          if (realActivity && message.timing.completed !== null) activityTimes.push(message.timing.completed);
          // Process retries/turns/compaction even when the assistant step is already indexed.
          const messageExtras = extractMessageExtras(message, sessionId);
          if (messageExtras.users) extras.users!.push(...messageExtras.users);
          if (messageExtras.compactions) extras.compactions!.push(...messageExtras.compactions);
          if (messageExtras.retries) extras.retries!.push(...messageExtras.retries);
          if (this.store.hasStep(this.source.sourceId, sessionId, message.id)) {
            reachedKnownBoundary = true;
            continue;
          }
          const step = extractStep(message, sessionId);
          if (!step) continue;
          extracted.push({ step, tools: extractTools(message, sessionId) });
        }
        const hasExtras = (extras.users?.length ?? 0) + (extras.compactions?.length ?? 0) + (extras.retries?.length ?? 0) > 0;
        if (extracted.length > 0 || activityTimes.length > 0 || hasExtras) {
          const committed = this.store.commitBackfillPage(
            this.source.sourceId,
            extracted.map((row) => ({ step: row.step, tools: row.tools })),
            sessionId, generation, () => this.source.capture(), activityTimes,
            { users: [...(extras.users ?? [])], compactions: [...(extras.compactions ?? [])], retries: [...(extras.retries ?? [])] }
          );
          if (!committed) return false;
          committedAny = true;
          extras.users = []; extras.compactions = []; extras.retries = [];
          activityTimes.length = 0;
        }
        if (reachedKnownBoundary) break; // covered the already-indexed boundary
        cursor = result?.cursor?.next ?? null;
        if (!cursor) break;
        if (seenCursors.has(cursor)) {
          // A repeated tail cursor means the gap is not covered. Keep the
          // committed rows but leave this session requiring resync.
          this.resyncRequired.add(sessionId);
          return false;
        }
        seenCursors.add(cursor);
      }
      this.markResynced(sessionId);
      // State transitions are driven by emitState(); do not short-circuit
      // reconnecting → catching_up → live via the first-commit hook.
      return true;
    } catch (error) {
      if (this.handlePermission(error)) return false; // no retry on permission failure
      // partial metrics retained; resyncRequired stays set for the bounded retry
      return committedAny && this.resyncRequired.size === 0;
    }
  }

  /** Entry point for decoded SSE frames; buffers them until source resolution completes. */
  enqueueFrame(frame: string, generation: number, sourceId: string): void {
    if (!this.framesPaused) { void this.handleFrame(frame, generation, sourceId); return; }
    if (this.pausedFrames.length >= MAX_PAUSED_FRAMES) {
      // Drop the buffered prefix and require resync instead of replaying stale frames.
      this.pausedFrames.length = 0;
      for (const id of this.watched.keys()) this.resyncRequired.add(id);
      for (const id of this.dirty) this.resyncRequired.add(id);
      this.eventGapCount += 1;
      return;
    }
    this.pausedFrames.push({ frame, generation, sourceId });
  }

  private async handleFrame(frame: string, generation: number, sourceId: string = this.source.sourceId): Promise<void> {
    // Reject stale frames before any queue, persistence or hint work.
    if (!this.source.isValid(generation) || this.source.sourceId !== sourceId) return;
    let type = '';
    let data = '';
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('event:')) type = line.slice(6).trim();
      else if (line.startsWith('type:')) type = line.slice(5).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (!type || type === 'server.connected') return;
    const event = normalizeEvent({ type, ...(data ? safeParse(data) : {}) });
    if (!event?.sessionId) return;
    this.lastEventAt = Date.now();
    const sessionId = event.sessionId;
    this.markDirty(sessionId);
    if (LIFECYCLE_TYPES.has(type)) await this.lifecycle(type, sessionId, generation);
    if (EXECUTION_ACTIVITY_TYPES.has(type)) {
      this.store.touchActivity(this.source.sourceId, sessionId, event.at, generation, () => this.source.capture());
    }
    if (LIVE_EVENT_TYPES.has(type)) {
      // Events may legitimately have neither a host ID nor a timestamp. Use a
      // local observation sequence for identity; never fabricate an event time.
      const recordId = event.eventId
        ?? `${type}:${sessionId}:local:${this.localNonce}:${generation}:${++this.observationSeq}`;
      this.store.addLiveEvent(this.source.sourceId, sessionId, recordId, event.eventId, type,
        event.at, event.errorType, event.errorStatus, generation, () => this.source.capture(),
        event.assistantMessageId, event.attempt);
      this.hooks.onSessionChanged(sessionId);
    }
    if (RECONCILE_TYPES.has(type)) this.hooks.onReconcile(sessionId);
    if (!FINAL_STEP_TYPES.has(type) || !event.assistantMessageId) return;
    await this.finalStep(generation, sessionId, event.assistantMessageId, event);
  }

  private async lifecycle(type: string, sessionId: string, generation: number): Promise<void> {
    if (type === 'session.deleted') {
      // Use the generation captured with the event, not a fresh one, so a stale
      // delete event cannot tombstone a newer source.
      const affected = this.store.tombstoneTree(this.source.sourceId, sessionId, generation, () => this.source.capture());
      if (affected && this.source.isValid(generation)) {
        for (const id of affected) this.hooks.onSessionChanged(id);
      }
      return;
    }
    const captured = this.source.capture();
    try {
      const payload = await this.client.get<unknown>(`/api/session/${encodeURIComponent(sessionId)}`, this.readAbort?.signal);
      if (!this.source.isValid(captured) || !this.source.isValid(generation)) return;
      const info = normalizeSession(decodeSessionDetail(payload, sessionId));
      if (!info) return;
      const snapshot = sessionSnapshot(info);
      if (!snapshot) return;
      if (type === 'session.archived') snapshot.archived = 1;
      if (type === 'session.unarchived') snapshot.archived = 0;
      const prior = this.store.sessionSnapshot(sessionId);
      snapshot.activityAt = prior?.activityAt ?? null;
      snapshot.indexedCount = prior?.indexedCount ?? 0;
      snapshot.historyState = prior?.historyState ?? 'recent';
      snapshot.liveCaptureStart = prior?.liveCaptureStart ?? null;
      // Lifecycle events are newer than the metadata snapshot that produced the prior row,
      // even when the upstream time.updated value is identical.
      snapshot.metadataObservedAt = (prior?.metadataObservedAt ?? 0) + 1;
      const current = this.source.capture();
      this.store.upsertSession(this.source.sourceId, snapshot, current, captured);
      this.store.bumpAggregate(sessionId);
      this.store.bumpAggregate('global');
      this.hooks.onSessionChanged(sessionId);
    } catch (error) {
      if (this.handlePermission(error)) return; // no history_only state or retry storm
      // transient read failure: next lifecycle/usage event retries; cached data retained
    }
  }

  private async finalStep(generation: number, sessionId: string, messageId: string, event: NormalizedEvent): Promise<void> {
    if (this.source.readBlocked) return; // permission required: no further OpenCode reads
    // Namespaced by source: a different OpenCode source may legitimately reuse IDs.
    const dedupeKey = `${this.source.sourceId}:${sessionId}:${messageId}`;
    if (this.completedReads.has(dedupeKey)) return;
    if (this.store.hasStep(this.source.sourceId, sessionId, messageId)
      && !this.store.isPartialStep(this.source.sourceId, sessionId, messageId)) {
      this.markReadCompleted(dedupeKey); // only complete rows are permanently deduped
      return;
    }
    // A partial row stays re-readable so a later authoritative message upgrades it.
    // In-flight dedupe is source/session/message scoped too; generation is only
    // a stale-batch guard inside fetchAndCommit, never part of the dedupe key.
    const inFlightKey = dedupeKey;
    const current = this.inFlight.get(inFlightKey);
    if (current) {
      if (current.generation === generation) {
        await current.promise;
        return;
      }
      // A newer generation arrived while an older read was in flight. The old
      // read will discard its batch; chain exactly one fresh fetch after it.
      const chained = current.promise
        .then(() => this.fetchAndCommit(generation, sessionId, messageId, dedupeKey, event))
        .finally(() => { if (this.inFlight.get(inFlightKey)?.promise === chained) this.inFlight.delete(inFlightKey); });
      this.inFlight.set(inFlightKey, { generation, promise: chained });
      await chained;
      return;
    }
    const task = this.fetchAndCommit(generation, sessionId, messageId, dedupeKey, event)
      .finally(() => { if (this.inFlight.get(inFlightKey)?.promise === task) this.inFlight.delete(inFlightKey); });
    this.inFlight.set(inFlightKey, { generation, promise: task });
    await task;
  }

  private async fetchAndCommit(
    generation: number, sessionId: string, messageId: string, dedupeKey: string,
    event: NormalizedEvent = {
      type: 'session.step.ended', eventId: null, sessionId, assistantMessageId: messageId,
      attempt: null, at: null, errorType: null, errorStatus: null,
      tokens: null, costUsd: null, status: null
    }
  ): Promise<void> {
    const sourceId = this.source.sourceId;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.source.readBlocked) return; // no final-step retry after permission failure
      try {
        const payload = await this.readFinalMessage(sessionId, messageId, generation, sourceId);
        if (!this.source.isValid(generation)) return; // discard whole batch on source change
        const message = normalizeMessage(payload);
        if (!message) {
          await this.persistPartial(sourceId, sessionId, messageId, dedupeKey, event, generation);
          return;
        }
        const step = extractStep(message, sessionId);
        if (!step) return;
        // Carry the final event's allowlisted identity onto the authoritative row.
        step.eventType = event.type;
        step.eventTokens = event.tokens;
        step.eventCostUsd = event.costUsd;
        step.eventStatus = event.status;
        step.outcome = this.outcomeFromMessage(step, message, event);
        step.persistence = 'authoritative';
        step.eventAt = event.at ?? null;
        const prior = this.store.sessionSnapshot(sessionId);
        const activityAt = message.timing.completed ?? message.timing.created ?? null; // never fabricate
        const snapshot: SessionSnapshot | null = {
          sessionId,
          parentId: prior?.parentId ?? null,
          projectId: prior?.projectId ?? null,
          createdAt: prior?.createdAt ?? null,
          activityAt,
          archived: prior?.archived ?? 0,
          deleted: prior?.deleted ?? 0,
          historyState: prior?.historyState ?? 'recent',
          indexedCount: (prior?.indexedCount ?? 0) + (this.store.hasStep(sourceId, sessionId, messageId) ? 0 : 1),
          oldestIndexedAt: prior?.oldestIndexedAt ?? activityAt,
          newestIndexedAt: activityAt ?? prior?.newestIndexedAt ?? null,
          liveCaptureStart: prior?.liveCaptureStart ?? activityAt ?? null,
          costUsd: prior?.costUsd ?? null,
          input: prior?.input ?? null, output: prior?.output ?? null, reasoning: prior?.reasoning ?? null,
          cacheRead: prior?.cacheRead ?? null, cacheWrite: prior?.cacheWrite ?? null,
          observedAt: prior?.observedAt ?? null,
          metadataObservedAt: prior?.metadataObservedAt ?? null
        };
        const committed = this.store.commitFinalStep(
          this.source.sourceId, step, extractTools(message, sessionId), snapshot,
          generation, () => this.source.capture()
        );
        if (!committed) return;
        this.markProcessed(sessionId);
        this.markReadCompleted(dedupeKey);
        if (!this.firstCommitSeen) {
          this.firstCommitSeen = true;
          this.hooks.onFirstCommit?.(sessionId);
          this.emitState();
        }
        this.hooks.onSessionChanged(sessionId);
        return;
      } catch (error) {
        if (this.handlePermission(error)) return;
        if (attempt === 2) {
          await this.persistPartial(sourceId, sessionId, messageId, dedupeKey, event, generation);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
  }

  /** Authoritative outcome comes from message finish/error plus the final event status. */
  private outcomeFromMessage(step: StepMetrics, message: ReturnType<typeof normalizeMessage>, event: NormalizedEvent): StepOutcome {
    const finish = (message?.finish ?? step.finish ?? '').toLowerCase();
    const status = (event.status ?? '').toLowerCase();
    // Explicit interruption wins even when an error type/status is also present.
    if (finish.includes('interrupt') || status.includes('interrupt')) return 'interrupted';
    if (message?.errorType !== null && message?.errorType !== undefined) return 'failed';
    if (finish.includes('fail') || status.includes('fail')) return 'failed';
    if (step.timing.firstToken === null && !finish && !status) return 'timing_unavailable';
    return 'completed';
  }

  /** A JSON 401/403 has the same read-stopping effect as an SSE 401/403. */
  private handlePermission(error: unknown): boolean {
    const code = (error as { code?: string } | null)?.code;
    if (code !== 'PERMISSION_REQUIRED') return false;
    this.source.blockReads();
    this.hooks.onPermissionRequired?.('permission_required');
    return true;
  }

  /** Persist event-derived partial metrics without permanently closing the read. */
  private async persistPartial(
    sourceId: string, sessionId: string, messageId: string, dedupeKey: string,
    event: NormalizedEvent, generation: number
  ): Promise<void> {
    const partial = this.partialStepFromEvent(event, sessionId, messageId);
    if (!partial) return;
    const prior = this.store.sessionSnapshot(sessionId);
    const alreadyCounted = this.store.hasStep(sourceId, sessionId, messageId);
    const snapshot: SessionSnapshot = prior ? {
      ...prior, sessionId,
      activityAt: event.at ?? prior.activityAt,
      indexedCount: (prior.indexedCount ?? 0) + (alreadyCounted ? 0 : 1),
      historyState: 'partial'
    } : {
      sessionId, parentId: null, projectId: null, createdAt: null,
      activityAt: event.at ?? null, archived: 0, deleted: 0,
      historyState: 'partial', indexedCount: alreadyCounted ? 0 : 1,
      oldestIndexedAt: event.at ?? null, newestIndexedAt: event.at ?? null, liveCaptureStart: null,
      costUsd: null, input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null,
      observedAt: null, metadataObservedAt: null
    };
    const committed = this.store.commitFinalStep(sourceId, partial, [], snapshot, generation, () => this.source.capture());
    if (!committed) return;
    this.store.setSessionHistoryState(sourceId, sessionId, false);
    // Deliberately not added to completedReads: a later authoritative read upgrades this row.
    void dedupeKey;
    this.firstCommitSeen = true;
    this.hooks.onFirstCommit?.(sessionId);
    this.hooks.onSessionChanged(sessionId);
    this.emitState();
  }

  /** Build a partial, explicitly-labeled step from allowlisted final-event fields. */
  private partialStepFromEvent(event: NormalizedEvent, sessionId: string, messageId: string) {
    const tokens = event.tokens ?? {
      input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null
    };
    const interrupted = event.type.includes('interrupted') || (event.status ?? '').includes('interrupted');
    const failed = !interrupted && (event.type.includes('failed') || event.errorType !== null);
    const outcome: StepOutcome = interrupted ? 'interrupted' : failed ? 'failed' : 'timing_unavailable';
    return {
      messageId, sessionId, turnId: null, agent: null, providerId: null, modelId: null, modelVariant: null,
      timing: { created: null, firstToken: null, streamed: null, completed: null },
      tokens,
      costUsd: event.costUsd,
      costSource: null,
      costKind: null,
      finish: event.status,
      errorType: event.errorType ?? (failed ? 'assistant_step_unavailable' : null),
      errorStatus: event.errorStatus,
      eventType: event.type,
      eventTokens: event.tokens,
      eventCostUsd: event.costUsd,
      eventStatus: event.status,
      outcome,
      persistence: 'partial' as const,
      eventAt: event.at ?? null,
      fieldHash: hashFields(['partial-live-event', event.type, messageId, event.at, event.eventId, event.costUsd, tokens])
    };
  }

  /** Prefer the single-message read; on cap/413 restart the list fallback at 50→10→1. */
  private async readFinalMessage(sessionId: string, messageId: string, generation: number, sourceId: string): Promise<unknown> {
    const stale = (): boolean =>
      (typeof this.source.isValid === 'function' && !this.source.isValid(generation))
      || (!!this.source.sourceId && !!sourceId && this.source.sourceId !== sourceId);
    try {
      const single = await this.client.get(`/api/session/${encodeURIComponent(sessionId)}/message/${encodeURIComponent(messageId)}`, this.readAbort?.signal);
      return stale() ? null : decodeMessageDetail(single, messageId);
    } catch (error) {
      if (this.handlePermission(error)) return null;
      const code = (error as { code?: string } | null)?.code;
      const status = (error as { status?: number } | null)?.status;
      if (!code || !['NOT_FOUND', 'SOURCE_UNAVAILABLE', 'CAP_EXCEEDED', 'TRANSFER_CAP_EXCEEDED'].includes(code)) {
        if (status !== 413) throw error;
      }
      type FallbackPage = { data?: unknown[]; cursor?: { next?: string | null } };
      for (const limit of [50, 10, 1]) {
        try {
          let cursor: string | null = null;
          const seenCursors = new Set<string>();
          for (;;) {
            const route: string = cursor
              ? `/api/session/${encodeURIComponent(sessionId)}/message?cursor=${encodeURIComponent(cursor)}&limit=${limit}`
              : `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=${limit}`;
            const result = decodeMessagePage(await this.client.get<unknown>(route, this.readAbort?.signal));
            if (stale()) return null; // rotation during the fallback: never write history
            const rows: unknown[] = result.data;
            const found = rows.find((row: unknown) => {
              const value = row as { id?: string; info?: { id?: string } };
              return value?.id === messageId || value?.info?.id === messageId;
            });
            if (found) return found;
            cursor = result?.cursor?.next ?? null;
            if (!cursor) break;
            if (seenCursors.has(cursor)) break; // retry at the next page size, never claim completion
            seenCursors.add(cursor);
          }
        } catch (pageError) {
          const pageCode = (pageError as { code?: string } | null)?.code;
          const pageStatus = (pageError as { status?: number } | null)?.status;
          if (pageCode === 'CAP_EXCEEDED' || pageCode === 'TRANSFER_CAP_EXCEEDED' || pageStatus === 413) {
            continue; // restart pagination at the smaller page size
          }
          // An unreadable list (404, JSON inactivity, invalid response, ...)
          // cannot satisfy the final message: leave the step partial.
          return null;
        }
      }
      // A single unreadable message leaves history partial rather than fabricating metrics.
      // Never write history after a rotation has moved the namespace.
      if (stale()) return null;
      this.store.setSessionHistoryState(sourceId, sessionId, false);
      return null;
    }
  }
}

function safeParse(text: string): Record<string, unknown> {
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
}

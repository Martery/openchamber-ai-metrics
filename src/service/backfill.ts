import { randomUUID } from 'node:crypto';
import type { OpenCodeClient } from './opencode';
import type { Store, SessionSnapshot } from './store';
import type { SourceState } from './source';
import { normalizeMessage, normalizeSession } from './schemas';
import { extractMessageExtras, extractStep, extractTools, sessionSnapshot } from './ingest';
import { collectTree, type TreeSourceNode } from '../shared/tree';
import type { JobDTO, Scope } from '../shared/contracts';

type Mode = 'recent' | 'full';
type Job = {
  jobId: string; sessionId: string; scope: Scope; mode: Mode;
  state: JobDTO['state']; currentSession: string | null; pagesCommitted: number;
  errorClass: string | null; updatedAt: number;
};
type Chain = { sessionId: string; chainId: string; cursor: string | null; filtersJson: string; complete: boolean; updatedAt: number };

export class Backfill {
  private readonly cancelled = new Set<string>();
  private readonly leases = new Map<string, number>();
  private readonly PAGE_YIELD_MS = 100;

  constructor(
    private client: OpenCodeClient,
    private store: Store,
    private source: SourceState,
    private onChanged: (sessionId: string) => void,
    private onPermissionRequired: () => void = () => {}
  ) {}

  get settings() {
    return this.store.getSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 50 });
  }

  touch(sessionId: string): void { this.leases.set(sessionId, Date.now()); }

  getJob(jobId: string): JobDTO | null { return this.toJob(this.store.getJob(jobId)); }

  private toJob(row: any): JobDTO | null {
    if (!row) return null;
    return {
      jobId: row.job_id, sessionId: row.session_id, scope: row.scope, mode: row.mode,
      state: row.state, currentSession: row.current_session ?? null,
      pagesCommitted: Number(row.pages_committed), errorClass: row.error_class ?? null,
      updatedAt: Number(row.updated_at)
    };
  }

  private readonly activeRuns = new Set<string>();

  start(sessionId: string, scope: Scope, mode: Mode): { jobId: string; resumed: boolean } {
    // Select the active job for this session/scope regardless of recent/full mode.
    const existing = this.store.findActiveJob(sessionId, scope);
    if (existing) {
      if (this.activeRuns.has(existing.job_id)) {
        return { jobId: existing.job_id, resumed: true }; // coalesce: no second runner
      }
      if (existing.state === 'paused') {
        this.cancelled.delete(existing.job_id);
        this.save({ ...this.fromRow(existing), state: 'queued', errorClass: null, updatedAt: Date.now() });
      }
      const job = this.fromRow(this.store.getJob(existing.job_id));
      void this.run(job.jobId);
      return { jobId: job.jobId, resumed: true };
    }
    const job: Job = {
      jobId: randomUUID(), sessionId, scope, mode, state: 'queued',
      currentSession: null, pagesCommitted: 0, errorClass: null, updatedAt: Date.now()
    };
    this.save(job);
    void this.run(job.jobId);
    return { jobId: job.jobId, resumed: false };
  }

  cancel(sessionId: string, scope: Scope): boolean {
    const row = this.store.findActiveJob(sessionId, scope);
    if (!row || !['queued', 'running'].includes(row.state)) return false;
    this.cancelled.add(row.job_id);
    const job = this.fromRow(row);
    this.save({ ...job, state: 'paused', updatedAt: Date.now() });
    return true;
  }

  /** Retire active runners so a clear cannot be repopulated by an in-flight job. */
  cancelAll(): number {
    const rows = this.store.activeJobs();
    for (const row of rows) this.cancelled.add(row.job_id);
    return rows.length;
  }

  resumeOnStartup(): void {
    const now = Date.now();
    for (const row of this.store.activeJobs()) {
      // Restart only jobs that were active/watched within the 10-minute lease.
      if (now - Number(row.updated_at) > 10 * 60_000) continue;
      this.save({ ...this.fromRow(row), state: 'queued' });
      void this.run(row.job_id);
    }
  }

  private fromRow(row: any): Job {
    return {
      jobId: row.job_id, sessionId: row.session_id, scope: row.scope, mode: row.mode,
      state: row.state, currentSession: row.current_session ?? null,
      pagesCommitted: Number(row.pages_committed), errorClass: row.error_class ?? null,
      updatedAt: Number(row.updated_at)
    };
  }

  private save(job: Job): void { this.store.saveJob(job); }

  private currentJob(jobId: string): Job | null {
    const row = this.store.getJob(jobId);
    return row ? this.fromRow(row) : null;
  }

  private async run(jobId: string): Promise<void> {
    if (this.activeRuns.has(jobId)) return;
    this.activeRuns.add(jobId);
    const initialRow = this.store.getJob(jobId);
    if (!initialRow) { this.activeRuns.delete(jobId); return; } // cleared while queued
    const job = this.fromRow(initialRow);
    if (job.state === 'completed' || this.cancelled.has(jobId)) { this.activeRuns.delete(jobId); return; }
    this.save({ ...job, state: 'running', updatedAt: Date.now() });
    const generation = this.source.capture();
    try {
      const nodes = await this.discover(job.sessionId, generation, () => this.cancelled.has(jobId));
      if (!this.source.isValid(generation)) throw Object.assign(new Error('stale batch'), { code: 'STALE_BATCH' });
      let members = this.resolveMembers(job.sessionId, job.scope, nodes);
      let pages = job.pagesCommitted;
      for (const sessionId of members) {
        if (this.cancelled.has(jobId)) break;
        if (!this.source.isValid(generation)) throw Object.assign(new Error('stale batch'), { code: 'STALE_BATCH' });
        const liveJob = this.currentJob(jobId);
        if (!liveJob) return; // job deleted by a clear
        this.save({ ...liveJob, currentSession: sessionId, pagesCommitted: pages, updatedAt: Date.now() });
        pages += await this.backfillSession(sessionId, job.mode, generation, () => this.cancelled.has(jobId));
      }
      if (this.cancelled.has(jobId)) {
        // Persist the pages actually committed before pausing so a resumed job
        // reports the full chain count rather than restarting from zero.
        const paused = this.currentJob(jobId);
        if (paused) this.save({ ...paused, pagesCommitted: pages, updatedAt: Date.now() });
        return;
      }

      // Reconcile descendants: newly discovered children are backfilled and a
      // changed child set keeps the tree partial.
      let descendantsChanged = false;
      if (job.scope === 'tree') {
        const latest = await this.discover(job.sessionId, generation, () => this.cancelled.has(jobId));
        const beforeIds = new Set(nodes.map((node) => node.id));
        const afterIds = new Set(latest.map((node) => node.id));
        const beforeParents = new Map(nodes.map((node) => [node.id, node.parentId ?? null]));
        const afterParents = new Map(latest.map((node) => [node.id, node.parentId ?? null]));
        // Any ID-set or parent-map change pauses the tree, even when IDs are unchanged.
        descendantsChanged = beforeIds.size !== afterIds.size
          || [...afterIds].some((id) => !beforeIds.has(id))
          || [...afterIds].some((id) => beforeParents.get(id) !== afterParents.get(id));
        const newChildren = [...afterIds].filter((id) => !beforeIds.has(id));
        for (const id of newChildren) pages += await this.backfillSession(id, job.mode, generation, () => this.cancelled.has(jobId));
        // Recompute membership every time, including when the sets match.
        members = this.resolveMembers(job.sessionId, job.scope, latest);
      }

      const chainsComplete = job.mode === 'full' && members.length > 0 && members.every((id) => {
        const chain = this.store.getChain(id, 'messages:full');
        return !!chain && !!chain.complete && this.store.sessionSnapshot(id)?.historyState === 'complete';
      });
      const complete = chainsComplete && !descendantsChanged;
      // Last yield: re-check the generation immediately before persisting completeness.
      await new Promise((resolve) => setTimeout(resolve, this.PAGE_YIELD_MS));
      if (!this.source.isValid(generation)) throw Object.assign(new Error('stale batch'), { code: 'STALE_BATCH' });
      const finalJob = this.currentJob(jobId);
      if (!finalJob || this.cancelled.has(jobId)) return;
      this.save({ ...finalJob, state: complete ? 'completed' : 'paused', pagesCommitted: pages, errorClass: null, updatedAt: Date.now() });
    } catch (error) {
      const code = (error as { code?: string })?.code ?? 'BACKFILL_FAILED';
      if (code === 'PERMISSION_REQUIRED') { this.source.blockReads(); this.onPermissionRequired(); } // discovery/resync/run JSON 401/403
      const current = this.currentJob(jobId);
      if (current) this.save({ ...current, state: 'failed', errorClass: code, updatedAt: Date.now() });
    } finally {
      this.activeRuns.delete(jobId);
    }
  }

  private async backfillSession(sessionId: string, mode: Mode, generation: number, isCancelled: () => boolean = () => false): Promise<number> {
    if (this.source.readBlocked) {
      throw Object.assign(new Error('permission_required'), { code: 'PERMISSION_REQUIRED' });
    }
    const initialLimit = Math.max(1, Math.min(100, this.settings.backfillLimit));
    let limit = initialLimit;
    const chainId = `messages:${mode}`;
    let chain = this.store.getChain(sessionId, chainId) as Chain | null;
    if (chain?.complete) return 0;
    let pages = 0;
    let firstIds: string[] = [];
    if (chain?.filtersJson) {
      try { firstIds = (JSON.parse(chain.filtersJson) as { headIds?: string[] }).headIds ?? []; } catch {}
    }
    let headCaptured = firstIds.length > 0;
    // A valid chain ends when `next` is absent. Repeated cursors (including a
    // self-loop) are the only reason to stop early; no arbitrary page cap.
    const seenCursors = new Set<string>();
    if (chain?.cursor) seenCursors.add(chain.cursor);

    for (;;) {
      if (isCancelled()) break;
      if (this.source.readBlocked) {
        throw Object.assign(new Error('permission_required'), { code: 'PERMISSION_REQUIRED' });
      }
      const route = chain?.cursor
        ? `/api/session/${encodeURIComponent(sessionId)}/message?cursor=${encodeURIComponent(chain.cursor)}&limit=${limit}`
        : `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=${limit}`;
      const captured = this.source.capture();
      let response: { data?: unknown[]; cursor?: { next?: string | null; previous?: string | null } };
      try {
        response = await this.client.get(route);
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === 'CAP_EXCEEDED' || code === 'TRANSFER_CAP_EXCEEDED' || (error as { status?: number })?.status === 413) {
          // Validate both the request generation and the job generation before
          // mutating any chain. A stale cap response must delete nothing.
          if (!this.source.isValid(captured) || !this.source.isValid(generation)) {
            throw Object.assign(new Error('stale batch'), { code: 'STALE_BATCH' });
          }
          if (limit === initialLimit) limit = 10;
          else if (limit === 10) limit = 1;
          else break;
          // A new page size restarts only the current directional chain from
          // the head; other chains survive and reused cursors are not cycles.
          this.store.deleteChain(sessionId, chainId);
          chain = null;
          seenCursors.clear();
          continue;
        }
        if (code === 'PERMISSION_REQUIRED') { this.source.blockReads(); this.onPermissionRequired(); }
        throw error;
      }
      if (!this.source.isValid(captured) || !this.source.isValid(generation)) {
        throw Object.assign(new Error('stale batch'), { code: 'STALE_BATCH' });
      }
      const rows = Array.isArray(response.data) ? response.data : [];
      type PageRow = { step: import('../shared/contracts').StepMetrics; tools: import('./store').ToolRow[]; activity: number | null };
      const extracted: PageRow[] = [];
      const activityTimes: number[] = [];
      const extras: import('./store').BackfillExtras = { users: [], compactions: [], retries: [] };
      for (const value of rows) {
        const message = normalizeMessage(value);
        if (!message) continue;
        // Real activity only from user/assistant messages, plus execution
        // lifecycle events applied by the service; never synthetic roles or time.updated.
        if ((message.role === 'user' || message.role === 'assistant') && message.timing.created !== null) {
          activityTimes.push(message.timing.created);
        }
        const messageExtras = extractMessageExtras(message, sessionId);
        if (messageExtras.users) extras.users!.push(...messageExtras.users);
        if (messageExtras.compactions) extras.compactions!.push(...messageExtras.compactions);
        if (messageExtras.retries) extras.retries!.push(...messageExtras.retries);
        const step = extractStep(message, sessionId);
        if (!step) continue;
        extracted.push({ step, tools: extractTools(message, sessionId), activity: message.timing.created });
      }
      const committed = this.store.commitBackfillPage(
        this.source.sourceId, extracted.map((row) => ({ step: row.step, tools: row.tools })),
        sessionId, captured, () => this.source.capture(), activityTimes, extras
      );
      if (!committed) throw Object.assign(new Error('stale batch'), { code: 'STALE_BATCH' });
      if (!headCaptured) {
        firstIds = rows.slice(0, 3).map((r) => (r as { id?: string }).id ?? (r as any).info?.id ?? '');
        headCaptured = true;
      }
      pages += 1;
      this.onChanged(sessionId);
      const next = response.cursor?.next ?? null;
      const nextChain: Chain = {
        sessionId, chainId, cursor: next,
        filtersJson: JSON.stringify({ order: chain?.cursor ? null : 'desc', direction: 'next', limit, parentID: null, type: null, headIds: firstIds }),
        complete: false, updatedAt: Date.now()
      };
      this.store.saveChain(nextChain);
      chain = nextChain;
      if (!next) break;
      if (seenCursors.has(next)) {
        // A repeated cursor is a structural failure, never a completed history.
        // Keep the rows already committed, stop the walk, and leave it partial.
        this.store.saveChain({ ...nextChain, cursor: null, complete: false, updatedAt: Date.now() });
        this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
        throw Object.assign(new Error('cursor.next cycle'), { code: 'CURSOR_CYCLE' });
      }
      seenCursors.add(next);
      await new Promise((resolve) => setTimeout(resolve, this.PAGE_YIELD_MS));
    }

    if (isCancelled()) return pages;
    if (mode === 'full' && chain && !chain.cursor) {
      // Final-tail reconciliation: generation-check after the read, before saving completeness.
      const tailGeneration = this.source.capture();
      const tail = await this.client.get<{ data?: unknown[] }>(
        `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=${limit}`
      );
      if (!this.source.isValid(tailGeneration) || !this.source.isValid(generation)) {
        throw Object.assign(new Error('stale tail'), { code: 'STALE_BATCH' });
      }
      const tailIds = (tail.data ?? []).slice(0, 3).map((r) => (r as { id?: string }).id ?? (r as any).info?.id ?? '');
      const stable = tailIds.length === firstIds.length && tailIds.every((id, i) => id === firstIds[i]);
      this.store.saveChain({ ...chain, complete: stable, updatedAt: Date.now() });
      this.store.setSessionHistoryState(this.source.sourceId, sessionId, stable);
    } else {
      this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
    }
    await new Promise((resolve) => setTimeout(resolve, this.PAGE_YIELD_MS));
    return pages;
  }

  private resolveMembers(sessionId: string, scope: Scope, nodes: TreeSourceNode[]): string[] {
    if (scope === 'own') return [sessionId];
    const tree = collectTree(sessionId, nodes, this.settings.includeArchived);
    return tree.order;
  }

  private async discover(sessionId: string, generation: number, isCancelled: () => boolean = () => false): Promise<TreeSourceNode[]> {
    if (this.source.readBlocked) {
      throw Object.assign(new Error('permission_required'), { code: 'PERMISSION_REQUIRED' });
    }
    const nodes = new Map<string, TreeSourceNode>();
    const add = (value: unknown): TreeSourceNode | null => {
      const info = normalizeSession(value);
      if (!info) return null;
      const snapshot = sessionSnapshot(info);
      const prior = this.store.sessionSnapshot(info.id);
      if (snapshot && prior) {
        snapshot.activityAt = prior.activityAt;
        snapshot.indexedCount = prior.indexedCount;
        snapshot.historyState = prior.historyState;
        snapshot.costUsd = prior.costUsd;
        snapshot.input = prior.input; snapshot.output = prior.output; snapshot.reasoning = prior.reasoning;
        snapshot.cacheRead = prior.cacheRead; snapshot.cacheWrite = prior.cacheWrite;
        snapshot.observedAt = prior.observedAt;
      }
      // A later-discovered child of a deleted (or tombstoned) ancestor is itself tombstoned.
      let inheritedDeleted = false;
      let ancestor = info.parentId;
      const seenAncestors = new Set<string>();
      while (ancestor && !seenAncestors.has(ancestor) && seenAncestors.size < 64) {
        seenAncestors.add(ancestor);
        const persisted = this.store.sessionSnapshot(ancestor);
        const knownNode = nodes.get(ancestor);
        if (persisted?.deleted || knownNode?.deleted) { inheritedDeleted = true; break; }
        ancestor = persisted?.parentId ?? knownNode?.parentId ?? null;
      }
      const willBeDeleted = (prior?.deleted || inheritedDeleted) ? 1 : 0;
      // Tombstone transitions count as membership changes and cannot escape invalidation.
      const membershipChanged = !prior || prior.parentId !== info.parentId
        || prior.archived !== (info.archived ? 1 : 0) || prior.deleted !== willBeDeleted;
      if (snapshot) {
        snapshot.deleted = willBeDeleted;
        const committed = this.store.commitDiscoveryMembership(
          this.source.sourceId, snapshot, generation, generation, membershipChanged, () => this.source.capture()
        );
        if (!committed) throw Object.assign(new Error('stale discovery batch'), { code: 'STALE_BATCH' });
      }
      const node = { id: info.id, parentId: info.parentId, archived: !!info.archived, deleted: !!willBeDeleted };
      nodes.set(node.id, node);
      return node;
    };

    let current = sessionId;
    const visited = new Set<string>([current]);
    for (let depth = 0; depth < 64; depth += 1) {
      if (isCancelled()) return [...nodes.values()];
      const captured = this.source.capture();
      const value = await this.client.get<unknown>(`/api/session/${encodeURIComponent(current)}`);
      if (!this.source.isValid(captured)) throw Object.assign(new Error('stale batch'), { code: 'STALE_BATCH' });
      const node = add(value);
      if (!node?.parentId || visited.has(node.parentId)) break;
      visited.add(node.parentId);
      current = node.parentId;
    }

    const queue = [...nodes.keys()];
    const queued = new Set(queue);
    let queueIndex = 0;
    while (queueIndex < queue.length) {
      const parent = queue[queueIndex++];
      let cursor: string | null = null;
      const seenCursors = new Set<string>();
      for (;;) {
        if (isCancelled()) return [...nodes.values()];
        type SessionPage = { data?: unknown[]; cursor?: { next?: string | null } };
        const route: string = cursor
          ? `/api/session?parentID=${encodeURIComponent(parent)}&cursor=${encodeURIComponent(cursor)}&limit=100`
          : `/api/session?parentID=${encodeURIComponent(parent)}&order=desc&limit=100`;
        const captured = this.source.capture();
        const response: SessionPage = await this.client.get<SessionPage>(route);
        if (!this.source.isValid(captured)) throw Object.assign(new Error('stale batch'), { code: 'STALE_BATCH' });
        const children: TreeSourceNode[] = [];
        for (const childValue of response.data ?? []) {
          const node = add(childValue);
          if (node) children.push(node);
        }
        for (const child of children) {
          if (!queued.has(child.id)) { queued.add(child.id); queue.push(child.id); }
        }
        cursor = response.cursor?.next ?? null;
        if (!cursor) break;
        if (seenCursors.has(cursor)) {
          // Explicit incomplete discovery: never treat a cyclic child listing
          // as a fully discovered tree.
          this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
          throw Object.assign(new Error('descendant cursor cycle'), { code: 'CURSOR_CYCLE' });
        }
        seenCursors.add(cursor);
      }
    }
    return [...nodes.values()];
  }
}

function jobIdJob(store: Store, jobId: string): any { return store.getJob(jobId); }

// (kept below for compatibility with existing call sites)

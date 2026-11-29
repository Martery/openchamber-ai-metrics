import { randomUUID } from 'node:crypto';
import type { OpenCodeClient } from './opencode';
import { normalizeErrorClass } from './opencode';
import type { Store, SessionSnapshot } from './store';
import type { SourceState } from './source';
import { normalizeMessage, normalizeSession } from './schemas';
import { decodeSessionDetail, decodeSessionPage, decodeMessagePage } from './decode';
import { extractMessageExtras, extractStep, extractTools, sessionSnapshot } from './ingest';
import { collectTree, type TreeSourceNode } from '../shared/tree';
import type { BackfillTrigger, JobDTO, Scope } from '../shared/contracts';

type Mode = 'recent' | 'full';
type Job = {
  jobId: string; sessionId: string; scope: Scope; mode: Mode; trigger: BackfillTrigger;
  state: JobDTO['state']; currentSession: string | null; pagesCommitted: number;
  sessionsTotal: number; sessionsCompleted: number; errorClass: string | null;
  startedAt: number; finishedAt: number | null; updatedAt: number;
};
type Chain = { sessionId: string; chainId: string; cursor: string | null; filtersJson: string; complete: boolean; updatedAt: number };

const isCapError = (code: unknown): boolean => code === 'CAP_EXCEEDED' || code === 'TRANSFER_CAP_EXCEEDED';
const failure = (code: string): Error => Object.assign(new Error(code), { code });

export class Backfill {
  private readonly cancelled = new Set<string>();
  private readonly leases = new Map<string, number>();
  private readonly activeRuns = new Set<string>();
  private readonly tokens = new Map<string, object>();
  private readonly lanes = new Map<string, Promise<void>>();
  private readonly ancestorErrors = new Map<string, string>();
  private readonly PAGE_YIELD_MS = 100;

  constructor(
    private client: OpenCodeClient,
    private store: Store,
    private source: SourceState,
    private onChanged: (sessionId: string) => void,
    private onPermissionRequired: () => void = () => {},
    private dirtySessions: () => string[] = () => []
  ) {}

  get settings() {
    return this.store.getSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 50 });
  }

  touch(sessionId: string): void { this.leases.set(sessionId, Date.now()); }

  getJob(jobId: string): JobDTO | null { return this.toJob(this.store.getJob(jobId)); }

  findJobForSession(sessionId: string, scope: Scope): JobDTO | null {
    const rows = this.store.getJobsForSession(sessionId, scope);
    const active = rows.find((row) => ['queued', 'running', 'paused'].includes(row.state));
    return this.toJob(active ?? rows[0] ?? null);
  }

  private toJob(row: any): JobDTO | null {
    if (!row) return null;
    return {
      jobId: row.job_id, sessionId: row.session_id, scope: row.scope, mode: row.mode,
      trigger: row.trigger ?? 'manual', state: row.state,
      currentSession: row.current_session ?? null,
      pagesCommitted: Number(row.pages_committed ?? 0),
      sessionsTotal: Number(row.sessions_total ?? 0),
      sessionsCompleted: Number(row.sessions_completed ?? 0),
      errorClass: normalizeErrorClass(row.error_class),
      startedAt: Number(row.started_at ?? 0), finishedAt: row.finished_at ?? null,
      updatedAt: Number(row.updated_at ?? 0)
    };
  }

  private fromRow(row: any): Job {
    const dto = this.toJob(row)!;
    return { ...dto };
  }

  private save(job: Job): void { this.store.saveJob(job); }

  private currentJob(jobId: string): Job | null {
    const row = this.store.getJob(jobId);
    return row ? this.fromRow(row) : null;
  }

  private laneKey(sessionId: string, scope: Scope): string {
    return `${this.source.sourceId}|${sessionId}|${scope}`;
  }

  /** Serialize all work for one source/session/scope lane. */
  private queueRun(jobId: string, job: Job): void {
    const key = this.laneKey(job.sessionId, job.scope);
    const prior = this.lanes.get(key) ?? Promise.resolve();
    const task = prior.catch(() => {}).then(() => this.run(jobId));
    this.lanes.set(key, task);
    void task.finally(() => { if (this.lanes.get(key) === task) this.lanes.delete(key); });
  }

  private token(jobId: string): object {
    const value = {};
    this.tokens.set(jobId, value);
    return value;
  }

  private valid(jobId: string, token: object, generation: number): boolean {
    return this.tokens.get(jobId) === token
      && !this.cancelled.has(jobId)
      && this.source.isValid(generation)
      && !this.source.readBlocked;
  }

  /** False only for an owner-owned cancel/supersede; generation/read failures throw. */
  private assertLive(jobId: string, token: object, generation: number): boolean {
    if (this.tokens.get(jobId) !== token || this.cancelled.has(jobId)) return false;
    if (!this.source.isValid(generation)) throw failure('STALE_BATCH');
    if (this.source.readBlocked) throw failure('PERMISSION_REQUIRED');
    return true;
  }

  /** Every write goes through this guard: an invalidated runner writes nothing. */
  private saveIfLive(jobId: string, token: object, generation: number, patch: Partial<Job>): boolean {
    if (!this.valid(jobId, token, generation)) return false;
    return this.saveOwned(jobId, token, patch);
  }

  /** Persist progress immediately after a successful page (cancel-safe). */
  private recordPage(jobId: string, token: object): void {
    const current = this.currentJob(jobId);
    if (current) this.saveOwned(jobId, token, { pagesCommitted: current.pagesCommitted + 1, updatedAt: Date.now() });
  }

  /** Terminal/failure persistence after a source error: still token/cancel guarded. */
  private saveOwned(jobId: string, token: object, patch: Partial<Job>): boolean {
    if (this.tokens.get(jobId) !== token || this.cancelled.has(jobId)) return false;
    const current = this.currentJob(jobId);
    if (!current) return false;
    this.save({ ...current, ...patch });
    return true;
  }

  private nonceChainId(jobId: string): string { return `recent-attempt:${jobId}`; }

  /** Durable attempt nonce, independent of the JobDTO timestamps. */
  private storedAttemptNonce(sessionId: string, jobId: string): string | null {
    const entry = this.store.getChain(sessionId, this.nonceChainId(jobId));
    if (entry) {
      try {
        const value = JSON.parse(entry.filtersJson ?? '{}');
        if (typeof value.nonce === 'string' && value.nonce) return value.nonce;
      } catch {}
    }
    // Fallback for jobs whose nonce entry predates this field: derive it from
    // the owner recorded on the session's own one-page recent chain.
    const chain = this.store.getChain(sessionId, 'messages:recent');
    if (chain) {
      try {
        const owner = String(JSON.parse(chain.filtersJson ?? '{}').recentOwner ?? '');
        const prefix = `${jobId}:`;
        if (owner.startsWith(prefix)) return owner.slice(prefix.length);
      } catch {}
    }
    return null;
  }

  private rotateAttemptNonce(sessionId: string, jobId: string): string {
    const nonce = randomUUID();
    this.store.saveChain({ sessionId, chainId: this.nonceChainId(jobId), cursor: null,
      filtersJson: JSON.stringify({ nonce }), complete: true, updatedAt: Date.now() });
    return nonce;
  }

  private ensureAttemptNonce(sessionId: string, jobId: string): string {
    return this.storedAttemptNonce(sessionId, jobId) ?? this.rotateAttemptNonce(sessionId, jobId);
  }

  /** Durable owner token: a job/attempt only reuses chains it wrote itself. */
  private recentOwner(jobId: string, nonce: string): string {
    return `${jobId}:${nonce}`;
  }

  private modeChainComplete(id: string, mode: Mode, owner?: string): boolean {
    const chain = this.store.getChain(id, mode === 'recent' ? 'messages:recent' : 'messages:full');
    if (!chain || chain.cursor !== null || Number(chain.complete) !== 1) return false;
    if (mode === 'full') return this.store.sessionSnapshot(id)?.historyState === 'complete';
    let filters: Record<string, unknown> = {};
    try { filters = JSON.parse(chain.filtersJson ?? '{}'); } catch {}
    if (filters.recentOnePage !== true || filters.sourceGeneration !== this.source.capture()) return false;
    return owner === undefined || filters.recentOwner === owner;
  }

  /** Reconstruct finished members from mode-specific chains, never replaying a persisted count. */
  private completedMembers(members: string[], mode: Mode, owner?: string): number {
    return members.filter((id) => this.modeChainComplete(id, mode, owner)).length;
  }

  /** One pause checkpoint across all members: reopen the chain and force partial history. */
  private reopenFullMember(id: string): void {
    const chain = this.store.getChain(id, 'messages:full') as Chain | null;
    if (chain) this.store.saveChain({ sessionId: id, chainId: 'messages:full', cursor: chain.cursor,
      filtersJson: chain.filtersJson ?? '{}', complete: false, updatedAt: Date.now() });
    this.store.setSessionHistoryState(this.source.sourceId, id, false);
  }

  start(sessionId: string, scope: Scope, mode: Mode, trigger: BackfillTrigger = 'manual'): { jobId: string; resumed: boolean } {
    let existing = this.store.findActiveJob(sessionId, scope);
    if (existing) {
      const job = this.fromRow(existing);
      // A full request supersedes an active recent run and creates its own job.
      if (mode === 'full' && job.mode === 'recent') {
        this.supersedeRecent(sessionId, scope);
        existing = null;
      } else {
        // A recent request never downgrades or resumes a queued/running full job.
        if (mode === 'recent' && job.mode === 'full') return { jobId: job.jobId, resumed: true };
        if (job.state === 'paused') {
          // Explicit resume always queues, even if a cancelled runner's lane
          // task is still draining; the new token invalidates that stale runner.
          this.tokens.delete(job.jobId);
          this.cancelled.delete(job.jobId);
          // A superseded job rotates its durable nonce so pre-supersession
          // chains can never be reused. startedAt is never changed by a resume.
          if (job.errorClass === 'SUPERSEDED_BY_FULL') this.rotateAttemptNonce(job.sessionId, job.jobId);
          this.save({ ...job, state: 'queued', errorClass: null, updatedAt: Date.now() });
          this.queueRun(job.jobId, this.currentJob(job.jobId) ?? job);
          return { jobId: job.jobId, resumed: true };
        }
        // Idempotent scheduling: a queued/running job already owns its lane.
        // Duplicate starts coalesce without queueing another runner.
        const laneKey = this.laneKey(job.sessionId, job.scope);
        if (this.lanes.has(laneKey) || this.activeRuns.has(job.jobId)) {
          return { jobId: job.jobId, resumed: true };
        }
        return { jobId: job.jobId, resumed: true };
      }
    }
    if (mode === 'recent') {
      // Direct findJob keeps the completed automatic no-op independent of a
      // bounded session-job list filled by newer full jobs.
      const completed = this.completedRecent(sessionId);
      if (completed && trigger === 'panel-open') {
        return { jobId: completed.jobId, resumed: true };
      }
      // A new attempt also drops the selected session's chain immediately;
      // ownership in run() covers every other (including discovered) member.
      this.store.deleteChain(sessionId, 'messages:recent');
    }
    const job: Job = {
      jobId: randomUUID(), sessionId, scope, mode, trigger, state: 'queued',
      currentSession: null, pagesCommitted: 0, sessionsTotal: 0, sessionsCompleted: 0,
      errorClass: null, startedAt: 0, finishedAt: null, updatedAt: Date.now()
    };
    this.save(job);
    this.queueRun(job.jobId, job);
    return { jobId: job.jobId, resumed: false };
  }

  /** Full supersedes in-flight recent: invalidate token, pause, then queue behind the lane. */
  supersedeRecent(sessionId: string, scope: Scope): void {
    const row = this.store.findActiveJob(sessionId, scope);
    if (!row || row.mode !== 'recent') return;
    const job = this.fromRow(row);
    this.tokens.delete(job.jobId);
    this.cancelled.add(job.jobId);
    // The superseding owner resets the recent chain synchronously; the stale
    // runner's own catch/cursor paths must never perform this write.
    this.store.deleteChain(sessionId, 'messages:recent');
    this.save({ ...job, state: 'paused', errorClass: 'SUPERSEDED_BY_FULL', updatedAt: Date.now() });
  }

  cancel(sessionId: string, scope: Scope): boolean {
    const row = this.store.findActiveJob(sessionId, scope);
    if (!row || !['queued', 'running'].includes(row.state)) return false;
    this.cancelled.add(row.job_id);
    this.tokens.delete(row.job_id);
    const job = this.fromRow(row);
    this.save({ ...job, state: 'paused', updatedAt: Date.now() });
    return true;
  }

  cancelAll(): number {
    const rows = this.store.activeJobs();
    for (const row of rows) { this.cancelled.add(row.job_id); this.tokens.delete(row.job_id); }
    return rows.length;
  }

  resumeOnStartup(): void {
    for (const row of this.store.activeJobs()) {
      const job = this.fromRow(row);
      this.save({ ...job, state: 'queued' });
      this.queueRun(job.jobId, this.currentJob(job.jobId) ?? job);
    }
  }

  private completedRecent(sessionId: string): any | null {
    // Query the latest own+recent job directly. A newer full job is handled
    // earlier by the active-job branch and must not defeat the recent no-op.
    const job = this.store.findJob(sessionId, 'own', 'recent');
    if (!job || job.state !== 'completed') return null;
    const chain = this.store.getChain(sessionId, 'messages:recent');
    if (!chain || chain.cursor !== null || Number(chain.complete) !== 1) return null;
    let filters: Record<string, unknown> = {};
    try { filters = JSON.parse(chain.filters_json ?? chain.filtersJson ?? '{}'); } catch {}
    if (filters.recentOnePage !== true || filters.sourceGeneration !== this.source.capture()) return null;
    const nonce = this.storedAttemptNonce(sessionId, job.job_id);
    if (!nonce || filters.recentOwner !== this.recentOwner(job.job_id, nonce)) return null;
    return { jobId: job.job_id };
  }

  private async run(jobId: string): Promise<void> {
    if (this.activeRuns.has(jobId)) return;
    const initialRow = this.store.getJob(jobId);
    if (!initialRow) return;
    const job = this.fromRow(initialRow);
    if (job.state === 'completed' || this.cancelled.has(jobId)) return;
    this.activeRuns.add(jobId);
    const token = this.token(jobId);
    const generation = this.source.capture();
    this.ancestorErrors.delete(jobId);
    const startedAt = job.startedAt || Date.now();
    this.save({ ...job, state: 'running', startedAt, updatedAt: Date.now() });
    // Durable owner for this attempt: only chains this job wrote with its
    // persisted nonce can be preserved. Supersession rotates the nonce; new
    // jobs, queued cancels and foreign descendants never carry this owner.
    const owner = job.mode === 'recent'
      ? this.recentOwner(jobId, this.ensureAttemptNonce(job.sessionId, jobId)) : undefined;
    try {
      const scope = job.scope;
      let nodes = await this.discover(job.sessionId, generation, token, jobId, scope);
      if (!this.assertLive(jobId, token, generation)) return;
      let members = this.resolveMembers(job.sessionId, scope, nodes);
      // Reconstruct from mode-specific chains; a resumed run must not replay a
      // persisted sessionsCompleted count on top of already-finished members.
      let completed = this.completedMembers(members, job.mode, owner);
      if (!this.saveIfLive(jobId, token, generation, {
        sessionsTotal: members.length, sessionsCompleted: completed, updatedAt: Date.now()
      })) return;

      for (const sessionId of members) {
        if (!this.assertLive(jobId, token, generation)) return;
        if (!this.saveIfLive(jobId, token, generation, { currentSession: sessionId,
          sessionsCompleted: completed, updatedAt: Date.now() })) return;
        // Only a complete, current-generation chain owned by this attempt can
        // be skipped; full mode always re-walks and tail-validates.
        const skipMember = job.mode === 'recent' && this.modeChainComplete(sessionId, 'recent', owner);
        if (!skipMember) {
          if (job.mode === 'recent') {
            this.store.deleteChain(sessionId, 'messages:recent');
            await this.backfillRecent(sessionId, generation, token, jobId, job.trigger, owner!);
          } else await this.backfillFull(sessionId, generation, token, jobId);
        }
        // Recount from mode-specific chains; never replay a persisted count.
        completed = this.completedMembers(members, job.mode, owner);
        if (!this.assertLive(jobId, token, generation)) return;
        this.saveOwned(jobId, token, { sessionsCompleted: completed, updatedAt: Date.now() });
      }

      let descendantsChanged = false;
      if (scope === 'tree') {
        const latest = await this.discover(job.sessionId, generation, token, jobId, scope);
        if (!this.assertLive(jobId, token, generation)) return;
        const beforeIds = new Set(nodes.map((n) => n.id));
        const afterIds = new Set(latest.map((n) => n.id));
        const beforeParents = new Map(nodes.map((n) => [n.id, n.parentId ?? null]));
        const afterParents = new Map(latest.map((n) => [n.id, n.parentId ?? null]));
        descendantsChanged = beforeIds.size !== afterIds.size
          || [...afterIds].some((id) => !beforeIds.has(id))
          || [...afterIds].some((id) => beforeParents.get(id) !== afterParents.get(id));
        for (const id of [...afterIds].filter((id) => !beforeIds.has(id))) {
          if (!this.assertLive(jobId, token, generation)) return;
          if (!this.saveIfLive(jobId, token, generation, { currentSession: id,
            sessionsCompleted: completed, updatedAt: Date.now() })) return;
          if (!(job.mode === 'recent' && this.modeChainComplete(id, 'recent', owner))) {
            if (job.mode === 'recent') {
              this.store.deleteChain(id, 'messages:recent');
              await this.backfillRecent(id, generation, token, jobId, job.trigger, owner!);
            } else await this.backfillFull(id, generation, token, jobId);
          }
        }
        members = this.resolveMembers(job.sessionId, scope, latest);
        nodes = latest;
        // Recount against the current member set after descendant changes.
        completed = this.completedMembers(members, job.mode, owner);
        if (!this.assertLive(jobId, token, generation)) return;
        if (!this.saveIfLive(jobId, token, generation, { sessionsTotal: members.length,
          sessionsCompleted: completed, updatedAt: Date.now() })) return;
      }

      await new Promise((resolve) => setTimeout(resolve, this.PAGE_YIELD_MS));
      // Re-evaluate token/cancel/generation, dirty state and completeness after
      // the final yield: an edit or rotation during the pause window must still
      // pause instead of committing a stale "complete" checkpoint.
      if (!this.assertLive(jobId, token, generation)) return;
      const ancestorError = this.ancestorErrors.get(jobId) ?? null;
      const dirty = this.dirtySessions().length > 0;
      let complete = members.length > 0 && !descendantsChanged && !ancestorError;
      if (job.mode === 'full') {
        if (dirty) complete = false;
        if (complete) complete = members.every((id) => this.modeChainComplete(id, 'full'));
      } else if (complete) {
        complete = members.every((id) => this.modeChainComplete(id, 'recent'));
      }
      if (!complete && job.mode === 'full') {
        // One checkpoint across all members: dirty queue, unstable tree/tail,
        // changed descendants and ancestor errors all reopen full chains and
        // leave every member's history partial.
        for (const id of members) this.reopenFullMember(id);
      }
      completed = this.completedMembers(members, job.mode, owner);
      this.saveOwned(jobId, token, { state: complete ? 'completed' : 'paused',
        sessionsCompleted: completed, errorClass: ancestorError, finishedAt: complete ? Date.now() : null,
        updatedAt: Date.now() });
    } catch (error) {
      // A superseded/cancelled runner owns no catch-path side effects.
      if (this.tokens.get(jobId) !== token || this.cancelled.has(jobId)) return;
      const code = normalizeErrorClass((error as { code?: string })?.code ?? 'BACKFILL_FAILED');
      if (code === 'PERMISSION_REQUIRED' && this.source.isValid(generation)) { this.source.blockReads(); this.onPermissionRequired(); }
      // An invalidated runner must not persist a terminal state owned by the superseder.
      this.saveOwned(jobId, token, { state: 'failed', errorClass: code,
        finishedAt: Date.now(), updatedAt: Date.now() });
    } finally {
      this.activeRuns.delete(jobId);
      if (this.tokens.get(jobId) === token) this.tokens.delete(jobId);
    }
  }

  /** One successful newest page only; monotonic cap ladder, no cursor follow. */
  private async backfillRecent(sessionId: string, generation: number, token: object, jobId: string,
    trigger: BackfillTrigger, owner: string): Promise<number> {
    const configured = Math.max(1, Math.min(100, this.settings.backfillLimit));
    const initial = trigger === 'panel-open' ? Math.min(configured, 50) : configured;
    const ladder = [...new Set([initial, 50, 10, 1].filter((n) => n <= initial))].sort((a, b) => b - a);
    for (const limit of ladder) {
      if (!this.assertLive(jobId, token, generation)) return 0;
      try {
        const route = `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=${limit}`;
        const page = decodeMessagePage(await this.client.get<unknown>(route));
        if (!this.assertLive(jobId, token, generation)) return 0;
        const rows = page.data;
        if (!this.commitRows(sessionId, rows, generation)) throw failure('STALE_BATCH');
        this.recordPage(jobId, token);
        const headIds = rows.slice(0, 3).map((row) => this.rowId(row));
        this.store.saveChain({
          sessionId, chainId: 'messages:recent', cursor: null, complete: true,
          filtersJson: JSON.stringify({ recentOnePage: true, sourceGeneration: this.source.capture(),
            recentOwner: owner, order: 'desc', limit, headIds }), updatedAt: Date.now()
        });
        this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
        this.onChanged(sessionId);
        return 1;
      } catch (error) {
        if (!this.valid(jobId, token, generation)) return 0;
        const code = normalizeErrorClass((error as { code?: string })?.code) ?? 'BACKFILL_FAILED';
        if (isCapError(code) && limit > 1) continue;
        // At limit 1 a failed attempt leaves no committed page and resets the chain.
        if (isCapError(code)) {
          if (!this.assertLive(jobId, token, generation)) return 0;
          this.store.deleteChain(sessionId, 'messages:recent');
          this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
          throw failure('CAP_EXCEEDED');
        }
        if (code === 'PERMISSION_REQUIRED') { this.source.blockReads(); this.onPermissionRequired(); }
        throw failure(code);
      }
    }
    throw failure('CAP_EXCEEDED');
  }

  /** Full walk; at limit 1 the last valid cursor is retained for manual retry. */
  private async backfillFull(sessionId: string, generation: number, token: object, jobId: string): Promise<number> {
    const initial = Math.max(1, Math.min(100, this.settings.backfillLimit));
    const ladder = [...new Set([initial, 50, 10, 1].filter((n) => n <= initial))].sort((a, b) => b - a);
    let level = 0;
    let limit = ladder[0];
    let chain = this.store.getChain(sessionId, 'messages:full') as Chain | null;
    const chainWasComplete = !!chain && Number(chain.complete) === 1;
    // A tail cap at limit 1 leaves an explicit tail-only checkpoint: the walk
    // already reached the head, so a retry must not replay committed pages.
    const tailOnly = !!chain && chain.cursor === null
      && this.chainFilters(chain).walkExhausted === true;
    let pages = 0;
    let firstIds: string[] = [];
    try { firstIds = chain?.filtersJson ? (JSON.parse(chain.filtersJson).headIds ?? []) : []; } catch {}
    let headCaptured = firstIds.length > 0;
    const seenCursors = new Set<string>();
    if (chain?.cursor) seenCursors.add(chain.cursor);
    // A cap retry resumes the last valid cursor with its original producing
    // filters; only the limit changes, never the cursor or head.
    let producingFilters = chain?.filtersJson ?? JSON.stringify({ order: 'desc', direction: 'next', limit, parentID: null, type: null, headIds: firstIds });

    if (!chainWasComplete && !tailOnly) for (;;) {
      if (!this.assertLive(jobId, token, generation)) return pages;
      const route = chain?.cursor
        ? `/api/session/${encodeURIComponent(sessionId)}/message?cursor=${encodeURIComponent(chain.cursor)}&limit=${limit}`
        : `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=${limit}`;
      try {
        const page = decodeMessagePage(await this.client.get<unknown>(route));
        if (!this.assertLive(jobId, token, generation)) return pages;
        const rows = page.data;
        if (!this.commitRows(sessionId, rows, generation)) throw failure('STALE_BATCH');
        if (!headCaptured) { firstIds = rows.slice(0, 3).map((row) => this.rowId(row)); headCaptured = true; }
        pages += 1;
        if (!this.assertLive(jobId, token, generation)) return pages;
        this.recordPage(jobId, token);
        this.onChanged(sessionId);
        const next = page.cursor.next ?? null;
        const nextChain: Chain = {
          sessionId, chainId: 'messages:full', cursor: next,
          filtersJson: JSON.stringify({ order: chain?.cursor ? null : 'desc', direction: 'next',
            limit, parentID: null, type: null, headIds: firstIds }),
          complete: false, updatedAt: Date.now()
        };
        this.store.saveChain(nextChain);
        chain = nextChain;
        producingFilters = nextChain.filtersJson; // filters/limit that produced this cursor
        if (!next) break;
        if (seenCursors.has(next)) {
          if (!this.assertLive(jobId, token, generation)) return pages;
          this.store.saveChain({ ...nextChain, cursor: null, complete: false, updatedAt: Date.now() });
          this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
          throw failure('CURSOR_CYCLE');
        }
        seenCursors.add(next);
        await new Promise((resolve) => setTimeout(resolve, this.PAGE_YIELD_MS));
      } catch (error) {
        if (!this.valid(jobId, token, generation)) return pages;
        const code = normalizeErrorClass((error as { code?: string })?.code) ?? 'BACKFILL_FAILED';
        if (code === 'PERMISSION_REQUIRED') { this.source.blockReads(); this.onPermissionRequired(); }
        if (isCapError(code)) {
          // A stale cap response must not mutate any chain.
          if (!this.assertLive(jobId, token, generation)) return pages;
          if (!this.source.isValid(generation)) throw failure('STALE_BATCH');
          level += 1;
          if (level >= ladder.length) {
            // Keep the last valid full cursor so a manual retry resumes instead
            // of re-walking from the head and duplicating committed pages.
            if (!this.assertLive(jobId, token, generation)) return pages;
            if (chain) this.store.saveChain({ sessionId, chainId: 'messages:full', cursor: chain.cursor,
              complete: false,
              filtersJson: JSON.stringify({ ...JSON.parse(producingFilters), ...this.chainFilters(chain),
                capExceededAtLimit: limit, sourceGeneration: this.source.capture() }), updatedAt: Date.now() });
            this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
            throw failure('CAP_EXCEEDED');
          }
          limit = ladder[level];
          // Keep the last valid cursor and its producing filters; retry that
          // same cursor at the smaller limit instead of restarting from head.
          if (!this.assertLive(jobId, token, generation)) return pages;
          if (chain) this.store.saveChain({ sessionId, chainId: 'messages:full', cursor: chain.cursor,
            complete: false,
            filtersJson: JSON.stringify({ ...JSON.parse(producingFilters), ...this.chainFilters(chain), retryLimit: limit,
              sourceGeneration: this.source.capture() }), updatedAt: Date.now() });
          continue;
        }
        throw failure(code);
      }
    }

    if (!this.assertLive(jobId, token, generation)) return pages;
    const tailGeneration = this.source.capture();
    // Newest-page validation uses the same monotonic ladder as the walk, but
    // never calls recordPage: tail reads cannot increment pagesCommitted.
    let tailLevel = 0;
    for (;;) {
      const tailLimit = ladder[tailLevel];
      try {
        const tail = decodeMessagePage(await this.client.get<unknown>(
          `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=${tailLimit}`));
        if (!this.assertLive(jobId, token, generation)) return pages;
        if (!this.source.isValid(tailGeneration)) throw failure('STALE_BATCH');
        const tailIds = tail.data.slice(0, 3).map((row) => this.rowId(row));
        const stable = tailIds.length === firstIds.length && tailIds.every((id, i) => id === firstIds[i]);
        if (chain) {
          // walkExhausted is only valid for tail-CAP exhaustion. An unstable
          // head must clear it so the retry re-walks from the head.
          const filters: Record<string, unknown> = { ...this.chainFilters(chain), tailLimit };
          if (stable) filters.walkExhausted = true;
          else delete filters.walkExhausted;
          this.store.saveChain({ sessionId, chainId: 'messages:full', cursor: chain.cursor,
            filtersJson: JSON.stringify(filters), complete: stable, updatedAt: Date.now() });
        }
        this.store.setSessionHistoryState(this.source.sourceId, sessionId, stable);
        break;
      } catch (error) {
        if (!this.valid(jobId, token, generation)) return pages;
        const code = normalizeErrorClass((error as { code?: string })?.code) ?? 'BACKFILL_FAILED';
        if (code === 'PERMISSION_REQUIRED') { this.source.blockReads(); this.onPermissionRequired(); }
        if (!isCapError(code)) throw failure(code);
        if (!this.assertLive(jobId, token, generation)) return pages;
        if (tailLevel < ladder.length - 1) { tailLevel += 1; continue; }
        // Limit 1 still capped: keep an explicit tail-only checkpoint with the
        // last valid cursor and stay incomplete/partial for a retry.
        if (chain) this.store.saveChain({ sessionId, chainId: 'messages:full', cursor: chain.cursor,
          filtersJson: JSON.stringify({ ...this.chainFilters(chain), walkExhausted: true,
            tailCapExceededAtLimit: 1, sourceGeneration: this.source.capture() }),
          complete: false, updatedAt: Date.now() });
        this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
        throw failure(code); // retain CAP_EXCEEDED vs TRANSFER_CAP_EXCEEDED
      }
    }
    await new Promise((resolve) => setTimeout(resolve, this.PAGE_YIELD_MS));
    return pages;
  }

  private chainFilters(chain: Chain): Record<string, unknown> {
    try { return JSON.parse(chain.filtersJson ?? '{}'); } catch { return {}; }
  }

  private rowId(row: unknown): string {
    const value = row as { id?: string; info?: { id?: string } };
    return typeof value?.id === 'string' ? value.id : (typeof value?.info?.id === 'string' ? value.info.id : '');
  }

  private commitRows(sessionId: string, rows: unknown[], generation: number): boolean {
    type PageRow = { step: import('../shared/contracts').StepMetrics; tools: import('./store').ToolRow[]; activity: number | null };
    const extracted: PageRow[] = [];
    const activityTimes: number[] = [];
    const extras: import('./store').BackfillExtras = { users: [], compactions: [], retries: [] };
    for (const value of rows) {
      const message = normalizeMessage(value);
      if (!message) continue;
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
    return this.store.commitBackfillPage(this.source.sourceId,
      extracted.map((row) => ({ step: row.step, tools: row.tools })), sessionId, generation,
      () => this.source.capture(), activityTimes, extras);
  }

  private resolveMembers(sessionId: string, scope: Scope, nodes: TreeSourceNode[]): string[] {
    if (scope === 'own') return [sessionId];
    const order = collectTree(sessionId, nodes, this.settings.includeArchived).order;
    // An unreachable/cyclic root yields no tree order; the selected session
    // must still be backfilled so its rows and partial history are retained.
    return order.length > 0 ? order : [sessionId];
  }

  private async discover(sessionId: string, generation: number, token: object, jobId: string, scope: Scope): Promise<TreeSourceNode[]> {
    if (this.source.readBlocked) throw failure('PERMISSION_REQUIRED');
    const nodes = new Map<string, TreeSourceNode>();
    const add = (value: unknown): TreeSourceNode | null => {
      const info = normalizeSession(value);
      if (!info) return null;
      const snapshot = sessionSnapshot(info);
      const prior = this.store.sessionSnapshot(info.id);
      if (snapshot && prior) {
        snapshot.activityAt = prior.activityAt; snapshot.indexedCount = prior.indexedCount;
        snapshot.historyState = prior.historyState; snapshot.costUsd = prior.costUsd;
        snapshot.input = prior.input; snapshot.output = prior.output; snapshot.reasoning = prior.reasoning;
        snapshot.cacheRead = prior.cacheRead; snapshot.cacheWrite = prior.cacheWrite;
        snapshot.observedAt = prior.observedAt;
      }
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
      const membershipChanged = !prior || prior.parentId !== info.parentId
        || prior.archived !== (info.archived ? 1 : 0) || prior.deleted !== willBeDeleted;
      if (snapshot) {
        snapshot.deleted = willBeDeleted;
        if (!this.valid(jobId, token, generation)) return null;
        if (!this.store.commitDiscoveryMembership(this.source.sourceId, snapshot, generation, generation,
          membershipChanged, () => this.source.capture())) throw failure('STALE_BATCH');
      }
      const node = { id: info.id, parentId: info.parentId, archived: !!info.archived, deleted: !!willBeDeleted };
      nodes.set(node.id, node);
      return node;
    };

    // Selected session first: a 404 here is fatal and creates no row.
    let current = sessionId;
    let highestId = sessionId; // highest reachable root for BFS (HG-6)
    let ancestorFailure: string | null = null;
    for (let depth = 0; depth < 64; depth += 1) {
      if (!this.assertLive(jobId, token, generation)) return [...nodes.values()];
      const captured = this.source.capture();
      let value: unknown;
      try {
        value = decodeSessionDetail(await this.client.get<unknown>(`/api/session/${encodeURIComponent(current)}`), current);
      } catch (error) {
        const code = normalizeErrorClass((error as { code?: string })?.code) ?? 'BACKFILL_FAILED';
        if (current === sessionId) throw failure(code);
        // Only a missing ancestor is a structural PARENT_UNAVAILABLE. Auth,
        // network, inactivity and malformed-response failures stay terminal via
        // the run() catch — they must never be reclassified as a pause.
        if (code !== 'NOT_FOUND') throw failure(code);
        ancestorFailure = 'PARENT_UNAVAILABLE';
        break;
      }
      if (!this.source.isValid(captured)) throw failure('STALE_BATCH');
      const node = add(value);
      if (current !== sessionId && node && node.parentId && nodes.has(node.parentId)) {
        ancestorFailure = 'PARENT_CYCLE';
        break;
      }
      if (!node?.parentId) break;
      if (depth === 63) { ancestorFailure = 'DEPTH_LIMIT'; break; }
      highestId = node.parentId;
      current = node.parentId;
    }
    if (ancestorFailure && scope === 'tree') {
      // Structural ancestor problems pause a tree with partial history; own
      // scope simply continues backfilling the requested session in its mode.
      this.ancestorErrors.set(jobId, ancestorFailure);
      this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
    }
    if (scope === 'own') return [...nodes.values()];

    // BFS starts at the highest reachable root with true root-relative depths,
    // never rescanning children from every ancestor.
    const queue = [{ id: highestId, depth: 0 }];
    const queued = new Set(queue.map((entry) => entry.id));
    let queueIndex = 0;
    while (queueIndex < queue.length) {
      if (!this.assertLive(jobId, token, generation)) return [...nodes.values()];
      const entry = queue[queueIndex++];
      const parent = entry.id;
      if (entry.depth >= 64) {
        // Depth-limit is incomplete, not terminal.
        this.ancestorErrors.set(jobId, 'DEPTH_LIMIT');
        this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
        break;
      }
      let cursor: string | null = null;
      const seenCursors = new Set<string>();
      for (;;) {
        const route = cursor
          ? `/api/session?parentID=${encodeURIComponent(parent)}&cursor=${encodeURIComponent(cursor)}&limit=100`
          : `/api/session?parentID=${encodeURIComponent(parent)}&order=desc&limit=100`;
        const captured = this.source.capture();
        const response = decodeSessionPage(await this.client.get<unknown>(route));
        // Immediately after the await: a superseded/cancelled runner must not
        // write children, cursors, history or emit.
        if (!this.assertLive(jobId, token, generation)) return [...nodes.values()];
        if (!this.source.isValid(captured)) throw failure('STALE_BATCH');
        for (const childValue of response.items) {
          const child = add(childValue);
          if (child && !queued.has(child.id)) {
            queued.add(child.id);
            queue.push({ id: child.id, depth: entry.depth + 1 });
          }
        }
        cursor = response.nextCursor;
        if (!cursor) break;
        if (seenCursors.has(cursor)) {
          this.store.setSessionHistoryState(this.source.sourceId, sessionId, false);
          throw failure('CURSOR_CYCLE');
        }
        seenCursors.add(cursor);
      }
    }
    return [...nodes.values()];
  }
}

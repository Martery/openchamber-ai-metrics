import type { OpenCodeClient } from './opencode';
import type { Store } from './store';
import type { SourceState } from './source';
import { normalizeSession } from './schemas';
import { decodeSessionDetail } from './decode';
import { sessionSnapshot } from './ingest';

export class Reconciler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private client: OpenCodeClient,
    private store: Store,
    private source: SourceState,
    private onChanged: (sessionId: string) => void,
    private onPermissionRequired: () => void = () => {}
  ) {}

  schedule(sessionId: string): void {
    if (this.timers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      void this.refresh(sessionId);
    }, 400);
    this.timers.set(sessionId, timer);
  }

  private async refresh(sessionId: string): Promise<void> {
    if (this.source.readBlocked) return; // permission required: retain cached data, no retry storm
    const generation = this.source.capture();
    try {
      const payload = await this.client.get<unknown>(`/api/session/${encodeURIComponent(sessionId)}`);
      if (!this.source.isValid(generation)) return;
      const current = this.source.capture();
      const info = normalizeSession(decodeSessionDetail(payload, sessionId));
      if (!info) return;
      const snapshot = sessionSnapshot(info);
      if (!snapshot) return;
      const prior = this.store.sessionSnapshot(sessionId);
      snapshot.activityAt = prior?.activityAt ?? null;
      snapshot.liveCaptureStart = prior?.liveCaptureStart ?? null;
      snapshot.indexedCount = prior?.indexedCount ?? 0;
      snapshot.historyState = prior?.historyState ?? 'recent';
      this.store.upsertSession(this.source.sourceId, snapshot, current, generation);
      this.store.bumpAggregate(sessionId);
      this.store.bumpAggregate('global');
      this.onChanged(sessionId);
    } catch (error) {
      if ((error as { code?: string } | null)?.code === 'PERMISSION_REQUIRED') {
        this.source.blockReads();
        this.onPermissionRequired();
      }
      // retry on the next usage/execution event; cached data is retained; never log upstream bodies
    }
  }

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

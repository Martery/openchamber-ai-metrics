import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { Backfill } from '../../src/service/backfill';
import type { JobDTO } from '../../src/shared/contracts';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const row = (id: string) => ({
  id, type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'opencode' },
  cost: 0.01, tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 2, write: 0 } },
  time: { created: 1000, firstToken: 1050, streamed: 1100, completed: 1160 }
});

describe('Pass 3 — final-yield completeness and pause checkpoints', () => {
  it('HG-5: dirtiness introduced during the final yield reopens every member chain and history', async () => {
    const parents: Record<string, string | null> = { root: null, sel: 'root', child: 'sel' };
    const ids = Object.keys(parents);
    const dir = mkdtempSync(join(tmpdir(), 'oc-p3-dirty-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    store.setSettings({ retentionDays: 90, includeArchived: false, backfillLimit: 50 });
    const source = new SourceState(store);
    const dirty = new Set<string>();
    const client: any = {
      baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {},
      get: async (route: string) => {
        const url = new URL(route, 'http://127.0.0.1');
        if (url.pathname === '/api/session') {
          const parent = url.searchParams.get('parentID') ?? 'null';
          const data = Object.entries(parents)
            .filter(([, p]) => (p ?? 'null') === parent)
            .map(([id, p]) => ({ id, parentID: p, projectID: 'p', time: { created: 1, updated: 2 } }));
          return { data, cursor: { next: null, previous: null } };
        }
        const detail = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
        if (detail) {
          const id = decodeURIComponent(detail[1]);
          return { id, parentID: parents[id] ?? null, projectID: 'p', time: { created: 1, updated: 2 } };
        }
        const message = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
        if (message) {
          const id = decodeURIComponent(message[1]);
          return { data: [row(`${id}-m1`)], cursor: { next: null, previous: null } };
        }
        return { data: [], cursor: { next: null, previous: null } };
      }
    };
    const backfill = new Backfill(client, store, source, () => {}, () => {}, () => [...dirty]);
    (backfill as any).PAGE_YIELD_MS = 300; // widen the final-yield window
    try {
      const { jobId } = backfill.start('sel', 'tree', 'full');
      const ready = () => ids.every((id) => store.getChain(id, 'messages:full')?.complete === 1);
      const deadline = Date.now() + 5000;
      while (!ready() && Date.now() < deadline) await wait(10);
      expect(ready()).toBe(true); // all members were complete before the final yield

      // The dirty queue is populated during the final yield, after the earlier
      // completeness evaluation; the post-yield check must still see it.
      ids.forEach((id) => dirty.add(id));
      let job: JobDTO | null | undefined;
      const end = Date.now() + 5000;
      while (Date.now() < end) {
        job = backfill.getJob(jobId);
        if (job && ['completed', 'failed', 'paused'].includes(job.state)) break;
        await wait(25);
      }
      expect(job?.state).toBe('paused');
      expect(job?.finishedAt).toBeNull();
      for (const id of ids) {
        expect(store.getChain(id, 'messages:full')?.complete).toBe(0);
        expect(store.sessionSnapshot(id)?.historyState).toBe('partial');
      }
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

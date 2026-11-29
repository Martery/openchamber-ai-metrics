import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { OpenCodeClient } from '../../src/service/opencode';
import { Backfill } from '../../src/service/backfill';
import { handleApi, type ApiContext } from '../../src/service/api';
import type { Page, ReconciliationDTO, SummaryDTO } from '../../src/shared/contracts';

const SESSION = 'ses_rich';
const sessionInfo = { id: SESSION, projectID: 'p', cost: 0.05, tokens: { input: 1000, output: 400, reasoning: 100, cache: { read: 300, write: 100 } }, time: { created: 1000, updated: 5000 } };
const messages = [
  {
    id: 'msg_user', type: 'user', time: { created: 1000 }, tokens: {}
  },
  {
    id: 'msg_assistant', type: 'assistant', agent: 'build',
    model: { id: 'm', providerID: 'opencode', variant: 'high' }, cost: 0.02, finish: 'stop',
    tokens: { input: 1000, output: 400, reasoning: 100, cache: { read: 300, write: 100 } },
    time: { created: 1500, firstToken: 2000, streamed: 4000, completed: 5000 },
    retry: { attempt: 1, time: 1750 },
    content: [{ type: 'tool', id: 'tool_1', name: 'Bash', executed: true, time: { created: 4050, ran: 4100, completed: 4200 }, state: { status: 'completed' } }]
  },
  {
    id: 'msg_compaction', type: 'compaction', cost: 0.005,
    tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 20, write: 0 } },
    time: { created: 5100, completed: 5200 }, content: []
  }
];

describe('Stage 3 metrics completeness integration', () => {
  it('persists turns, tools, retries and compaction and serves reconciled breakdowns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-stage3-'));
    const store = new Store(dir);
    try {
      const source = new SourceState(store);
      const client = {
        get: async (route: string) => {
          if (route === `/api/session/${SESSION}`) return sessionInfo;
          if (route === '/api/session?parentID=null&order=desc&limit=100') return { data: [sessionInfo], cursor: { next: null } };
          if (route.startsWith('/api/session?parentID=')) return { data: [], cursor: { next: null } };
          if (route.startsWith(`/api/session/${SESSION}/message`)) return { data: messages, cursor: { next: null, previous: null } };
          return { data: [] };
        }
      } as unknown as OpenCodeClient;
      const backfill = new Backfill(client, store, source, () => {});
      const { jobId } = backfill.start(SESSION, 'own', 'full');
      for (let i = 0; i < 100; i += 1) {
        const job = store.getJob(jobId);
        if (job && ['completed', 'failed', 'paused'].includes(job.state)) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      expect(store.userBoundaries(SESSION).map((b) => b.userMessageId)).toContain('msg_user');
      expect(store.allTools(SESSION)).toHaveLength(1);
      expect(store.retries(SESSION)).toHaveLength(1);
      expect(store.compactionUsage(SESSION)[0].costUsd).toBe(0.005);

      const ctx: ApiContext = {
        store, source, live: { queueDepth: 0, lastEventAt: null, lastResyncAt: null } as any,
        backfill, localReady: true, localBindMs: 1, storageReadyMs: 2, captureState: 'live'
      };
      const summaryResponse = handleApi('GET', `/v1/session/${SESSION}`, new URLSearchParams('scope=own'), ctx) as any;
      const summary = summaryResponse.data as SummaryDTO;
      const reconciliation = summary.reconciliation as ReconciliationDTO;
      expect(reconciliation.assistantRecordedCost.value).toBe(0.02);
      expect(reconciliation.compactionRecordedCost.value).toBe(0.005);
      expect(reconciliation.sessionRecordedCost.value).toBe(0.05);
      expect(reconciliation.unattributedRemainder.value).toBeCloseTo(0.025, 10);
      expect(summary.dataQualityCount).toBe(0);
      expect(summary.toolOccupiedMs.value).toBe(100);

      const toolsPage = handleApi('GET', `/v1/session/${SESSION}/breakdowns`, new URLSearchParams('kind=tools&limit=20'), ctx) as any;
      expect((toolsPage.data as Page<unknown>).items).toHaveLength(1);
      const agentsPage = handleApi('GET', `/v1/session/${SESSION}/breakdowns`, new URLSearchParams('kind=agents&limit=20'), ctx) as any;
      expect((agentsPage.data as Page<unknown>).items.length).toBeGreaterThan(0);
      const failuresPage = handleApi('GET', `/v1/session/${SESSION}/breakdowns`, new URLSearchParams('kind=failures'), ctx) as any;
      expect((failuresPage.data as Page<unknown>).items[0]).toMatchObject({ retries: 1 });
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 15000);
});

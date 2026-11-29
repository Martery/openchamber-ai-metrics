import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../../src/service/store';
import type { StepMetrics } from '../../src/shared/contracts';

const step = (id: string, created = 1000): StepMetrics => ({
  messageId: id, sessionId: 'ses_hot', turnId: null, agent: 'build',
  providerId: 'opencode', modelId: 'm', modelVariant: null,
  timing: { created, firstToken: created + 50, streamed: created + 200, completed: created + 300 },
  tokens: { input: 100, output: 40, reasoning: 10, cacheRead: 30, cacheWrite: 10 },
  costUsd: 0.01, costSource: 'assistant_message', costKind: 'reported_or_estimated',
  finish: 'stop', errorType: null, errorStatus: null, fieldHash: id
});

const extras = () => ({
  users: [{ id: 'usr_1', createdAt: 900 }],
  compactions: [{ messageId: 'cmp_1', observedAt: 950,
    tokens: { input: 10, output: 5, reasoning: 1, cacheRead: 2, cacheWrite: 0 }, cost: null }],
  retries: [{ recordId: 'r1', eventId: null, messageId: 'msg_1', attempt: 1,
    scheduledAt: 1200, errorType: 'rate_limit', errorStatus: 429 }]
});

const page = (ids: string[]) => ids.map((id) => ({ step: step(id), tools: [] }));

describe('Store hot path', () => {
  it('keeps prepared-statement count bounded by SQL shape, not rows or page count', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-hot-stmts-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      expect(store.preparedStatementCount).toBe(22); // fixed API read/write SQL prepared once
      store.commitBackfillPage('src', page(['msg_1']), 'ses_hot', 1, () => 1, [], extras());
      const afterFirst = store.preparedStatementCount;
      expect(afterFirst).toBe(25); // + 3 optional extras statements
      for (let p = 0; p < 5; p += 1) {
        store.commitBackfillPage('src', page(Array.from({ length: 50 }, (_, i) => `msg_${p}_${i}`)),
          'ses_hot', 1, () => 1, [], extras());
      }
      expect(store.preparedStatementCount).toBe(afterFirst);
      expect(afterFirst).toBeLessThanOrEqual(30); // fixed-size cache + 3 optional extras
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('deduplicates repeated and within-page steps and preserves exact indexedCount after restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-hot-dupe-'));
    let store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.commitBackfillPage('src', page(['msg_1', 'msg_2', 'msg_2', 'msg_3']), 'ses_hot', 1, () => 1);
      expect(store.sessionSnapshot('ses_hot')?.indexedCount).toBe(3);
      // Same page again: no new rows, no new indexed count.
      store.commitBackfillPage('src', page(['msg_1', 'msg_2', 'msg_2', 'msg_3']), 'ses_hot', 1, () => 1);
      expect(store.sessionSnapshot('ses_hot')?.indexedCount).toBe(3);
      // Mixed known/new page: only the new message increments the counter.
      store.commitBackfillPage('src', page(['msg_2', 'msg_4']), 'ses_hot', 1, () => 1);
      expect(store.sessionSnapshot('ses_hot')?.indexedCount).toBe(4);
      expect(store.allSteps('ses_hot')).toHaveLength(4);
      store.close();
      store = new Store(dir);
      expect(store.sessionSnapshot('ses_hot')?.indexedCount).toBe(4);
      expect(store.allSteps('ses_hot')).toHaveLength(4);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('writes nothing at all when either generation guard fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-hot-stale-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      const outside = store.commitBackfillPage('src', page(['msg_1']), 'ses_hot', 1, () => 2);
      expect(outside).toBe(false);
      let reads = 0;
      const inside = store.commitBackfillPage('src', page(['msg_1']), 'ses_hot', 1, () => ++reads === 1 ? 1 : 2);
      expect(inside).toBe(false);
      expect(store.allSteps('ses_hot')).toHaveLength(0);
      expect(store.sessionSnapshot('ses_hot')).toBeNull();
      expect(store.getChain('ses_hot', 'messages:full')).toBeNull();
      expect(store.aggregateVersion('ses_hot')).toBe(0);
      expect(store.aggregateVersion('global')).toBe(0);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

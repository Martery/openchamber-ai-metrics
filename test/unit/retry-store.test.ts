import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../../src/service/store';

const step = {
  messageId: 'msg_1', sessionId: 'ses_1', turnId: null, agent: 'build',
  providerId: 'opencode', modelId: 'm', modelVariant: null,
  timing: { created: 1000, firstToken: 1050, streamed: 1200, completed: 1300 },
  tokens: { input: 100, output: 40, reasoning: 10, cacheRead: 30, cacheWrite: 10 },
  costUsd: 0.01, costSource: 'assistant_message' as const, costKind: 'reported_or_estimated' as const,
  finish: 'stop', errorType: null, errorStatus: null, fieldHash: 'h'
};

describe('retry persistence dedupe', () => {
  it('deduplicates a live retry against a historical retry by semantic key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-retry-dedupe-'));
    const store = new Store(dir);
    store.setMeta('source_id', 'src');
    try {
      store.commitBackfillPage('src', [{ step, tools: [] }], 'ses_1', 1, () => 1, [], {
        retries: [{ recordId: 'hist', eventId: null, messageId: 'msg_1', attempt: 1, scheduledAt: 1750, errorType: null, errorStatus: null }]
      });
      expect(store.retries('ses_1')).toHaveLength(1);
      store.addLiveEvent('src', 'ses_1', 'live1', 'event_1', 'session.retry.scheduled', 1750,
        'rate_limit', 429, 1, () => 1, 'msg_1', 1);
      expect(store.retries('ses_1')).toHaveLength(1); // same semantic key, different event ID
      store.addLiveEvent('src', 'ses_1', 'live2', 'event_2', 'session.retry.scheduled', 2750,
        'rate_limit', 429, 1, () => 1, 'msg_1', 2);
      expect(store.retries('ses_1')).toHaveLength(2); // new attempt is a distinct retry
      expect(store.retries('ses_1')[1]).toMatchObject({ eventId: 'event_2', messageId: 'msg_1', attempt: 2, scheduledAt: 2750 });
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

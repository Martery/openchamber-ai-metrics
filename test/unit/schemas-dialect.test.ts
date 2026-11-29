import { describe, expect, it } from 'vitest';
import { normalizeSession } from '../../src/service/schemas';
import { decodeSessionDetail } from '../../src/service/decode';
import { sessionSnapshot } from '../../src/service/ingest';

describe('session dialect normalization', () => {
  it('never derives activityAt from time.updated', () => {
    const floor = normalizeSession({ id: 'ses_a', parentID: null, time: { created: 100, updated: 9999 } });
    expect(floor?.activityAt).toBeNull();
    expect(floor?.createdAt).toBe(100);
    const wrapped = normalizeSession(decodeSessionDetail({ data: { id: 'ses_b', parentID: null, time: { created: 1, updated: 5000 } } }, 'ses_b'));
    expect(wrapped?.activityAt).toBeNull();
    expect(sessionSnapshot(normalizeSession({ id: 'ses_c', time: { created: 1, updated: 5000 } })!)?.activityAt).toBeNull();
  });

  it('maps floor boolean and 2.8 time.archived dialects to the same flag', () => {
    expect(normalizeSession({ id: 'a', archived: true, time: { created: 1, updated: 9 } })?.archived).toBe(1);
    expect(normalizeSession({ id: 'b', archived: false, time: { created: 1, updated: 9 } })?.archived).toBe(0);
    expect(normalizeSession({ id: 'c', time: { created: 1, updated: 9, archived: 0 } })?.archived).toBe(1);
    expect(normalizeSession({ id: 'd', time: { created: 1, updated: 9, archived: null } })?.archived).toBe(0);
  });
});

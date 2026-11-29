import { describe, expect, it } from 'vitest';
import { decodeSessionDetail, decodeSessionPage, decodeMessageDetail, decodeMessagePage, isPlainObject } from '../../src/service/decode';
import { OpenCodeError } from '../../src/service/opencode';

const invalid = () => new OpenCodeError('INVALID_RESPONSE');
class Fake { id = 'ses_1'; }
const session = { id: 'ses_1', parentID: null, projectID: 'p', time: { created: 1, updated: 2 } };
const message = { id: 'msg_1', role: 'assistant', tokens: {}, time: {} };
const page = (rows: unknown[], next: string | null = null, previous?: string | null) => ({
  data: rows, cursor: { next, ...(previous !== undefined ? { previous } : {}) }
});

describe('fail-closed response decoders', () => {
  it('accepts wrapped 2.8 and bare 2.7.3 session details', () => {
    expect(decodeSessionDetail(session, 'ses_1')).toEqual(session);
    expect(decodeSessionDetail({ data: session }, 'ses_1')).toEqual(session);
  });

  it('rejects malformed/mismatched data without falling back to a valid top-level id', () => {
    expect(() => decodeSessionDetail({ data: { id: 'other' }, id: 'ses_1' }, 'ses_1')).toThrow(invalid());
    expect(() => decodeSessionDetail({ data: null, id: 'ses_1' }, 'ses_1')).toThrow(invalid());
    expect(() => decodeSessionDetail({ data: [session], id: 'ses_1' }, 'ses_1')).toThrow(invalid());
    expect(() => decodeSessionDetail({ data: {}, id: 'ses_1' }, 'ses_1')).toThrow(invalid());
    expect(() => decodeSessionDetail({ id: 'other' }, 'ses_1')).toThrow(invalid());
  });

  it('uses exact plain-object prototype checks and rejects class instances', () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject(Object.create(null))).toBe(true);
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject(new Fake())).toBe(false);
    expect(() => decodeSessionDetail(new Fake(), 'ses_1')).toThrow(invalid());
    expect(() => decodeMessageDetail(new Date(), 'msg_1')).toThrow(invalid());
  });

  it('message detail accepts top-level id only; info.id is page-row-only', () => {
    expect(decodeMessageDetail(message, 'msg_1')).toEqual(message);
    expect(decodeMessageDetail({ data: message }, 'msg_1')).toEqual(message);
    expect(() => decodeMessageDetail({ info: { id: 'msg_1' } }, 'msg_1')).toThrow(invalid());
    expect(() => decodeMessageDetail({ data: { info: { id: 'msg_1' } } }, 'msg_1')).toThrow(invalid());
    expect(() => decodeMessageDetail({ data: message, id: 'msg_1' }, 'other')).toThrow(invalid());
  });

  it('validates page envelopes, cursors and every item before commit', () => {
    expect(decodeSessionPage(page([session], 'c1'))).toEqual({ items: [session], nextCursor: 'c1' });
    expect(decodeSessionPage(page([]))).toEqual({ items: [], nextCursor: null });
    expect(() => decodeSessionPage({ data: {}, cursor: { next: null } })).toThrow(invalid());
    expect(() => decodeSessionPage({ data: [], cursor: {} })).toThrow(invalid());
    expect(() => decodeSessionPage({ data: [], cursor: { next: 5 } })).toThrow(invalid());
    expect(() => decodeSessionPage({ data: [], cursor: { next: null, previous: 3 } })).toThrow(invalid());
    expect(() => decodeSessionPage(page([{ id: '' }]))).toThrow(invalid());
    expect(() => decodeSessionPage(page([session, { parentID: null }]))).toThrow(invalid());
  });

  it('message pages keep the envelope and allow floor info.id rows', () => {
    const decoded = decodeMessagePage(page([message, { info: { id: 'msg_2' } }], 'c2'));
    expect(decoded.data).toHaveLength(2);
    expect(decoded.cursor.next).toBe('c2');
    expect(() => decodeMessagePage(page([{ info: { id: '' } }]))).toThrow(invalid());
    expect(() => decodeMessagePage(page([new Fake()]))).toThrow(invalid());
  });
});

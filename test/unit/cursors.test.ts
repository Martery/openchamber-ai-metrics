import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from '../../src/shared/cursors';

const expected = { sourceId: 'src1', kind: 'steps' as const, scope: 'own' as const, revision: '7', sourceGeneration: '3', settings: '{}' };

describe('opaque panel cursors', () => {
  it('round-trips a bound cursor', () => {
    const token = encodeCursor({ ...expected, cursor: 'msg_42' });
    expect(decodeCursor(token, expected)).toBe('msg_42');
  });

  it('rejects numeric offsets and tampered bindings', () => {
    const offset = Buffer.from(JSON.stringify({ ...expected, offset: 5 })).toString('base64url');
    expect(decodeCursor(offset, expected)).toBeNull();
    const wrongScope = encodeCursor({ ...expected, scope: 'tree', cursor: 'msg_42' });
    expect(decodeCursor(wrongScope, expected)).toBeNull();
    const wrongRevision = encodeCursor({ ...expected, revision: '8', cursor: 'msg_42' });
    expect(decodeCursor(wrongRevision, expected)).toBeNull();
    expect(decodeCursor('garbage', expected)).toBeNull();
    const wrongGeneration = encodeCursor({ ...expected, sourceGeneration: '4', cursor: 'msg_42' });
    expect(decodeCursor(wrongGeneration, expected)).toBeNull();
  });
});

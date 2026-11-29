import type { Scope } from './contracts';

export type CursorBinding = {
  sourceId: string;
  kind: 'sessions' | 'steps' | 'tree' | 'breakdowns';
  scope: Scope;
  revision: string;
  /** Source generation invalidates every cursor on clear/rotation. */
  sourceGeneration: string;
  settings: string;
  filter?: string;
  sort?: string;
  cursor: string | null;
};

export function encodeCursor(binding: CursorBinding): string {
  return Buffer.from(JSON.stringify(binding)).toString('base64url');
}

export function decodeCursor(token: string | null, expected: Omit<CursorBinding, 'cursor'>): string | null {
  if (!token) return null;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as CursorBinding & Record<string, unknown>;
    // Opaque cursors never expose or accept numeric offsets.
    if ('offset' in parsed || 'page' in parsed) return null;
    if (parsed.sourceId !== expected.sourceId || parsed.kind !== expected.kind
      || parsed.scope !== expected.scope || parsed.revision !== expected.revision
      || parsed.sourceGeneration !== expected.sourceGeneration
      || parsed.settings !== expected.settings || (parsed.filter ?? '') !== (expected.filter ?? '')
      || (parsed.sort ?? '') !== (expected.sort ?? '')) return null;
    return typeof parsed.cursor === 'string' ? parsed.cursor : null;
  } catch {
    return null;
  }
}

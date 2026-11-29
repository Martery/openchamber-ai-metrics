import { describe, expect, it } from 'vitest';
import { collectTree, resolveRoot, treeIndexedSteps, type TreeSourceNode } from '../../src/shared/tree';

describe('session tree resolution', () => {
  it('resolves the highest root and includes descendants once', () => {
    const nodes: TreeSourceNode[] = [
      { id: 'root', parentId: null },
      { id: 'child', parentId: 'root' },
      { id: 'grand', parentId: 'child' },
      { id: 'other', parentId: 'root' }
    ];
    expect(resolveRoot('grand', new Map(nodes.map((n) => [n.id, n])))).toEqual({ rootId: 'root', marker: 'none' });
    const tree = collectTree('grand', nodes, false);
    expect(tree.order).toEqual(['root', 'child', 'other', 'grand']);
    expect(new Set(tree.order).size).toBe(4);
  });

  it('marks cycles and treats missing parents as orphan roots', () => {
    const cycle = [{ id: 'a', parentId: 'b' }, { id: 'b', parentId: 'a' }];
    const resolved = resolveRoot('a', new Map(cycle.map((n) => [n.id, n])));
    expect(resolved.marker).toBe('cycle');
    const orphan = collectTree('a', cycle, false);
    expect(orphan.marker).toBe('cycle');
    expect(resolveRoot('missing', new Map())).toEqual({ rootId: 'missing', marker: 'orphan' });
  });

  it('applies archive policy and tombstone markers without dropping metrics', () => {
    const nodes: TreeSourceNode[] = [
      { id: 'root', parentId: null },
      { id: 'archived', parentId: 'root', archived: true },
      { id: 'child', parentId: 'root', deleted: true }
    ];
    const excluded = collectTree('root', nodes, false);
    expect(excluded.order).toContain('child');
    expect(excluded.order).not.toContain('archived');
    const included = collectTree('root', nodes, true);
    expect(included.order).toContain('archived');
  });

  it('computes tree-inclusive step counts from disjoint session counts', () => {
    const nodes: TreeSourceNode[] = [{ id: 'root', parentId: null }, { id: 'child', parentId: 'root' }];
    const tree = collectTree('root', nodes, false);
    const indexed = new Map([['root', 3], ['child', 5]]);
    expect(treeIndexedSteps('root', tree, indexed)).toBe(8);
    expect(treeIndexedSteps('child', tree, indexed)).toBe(8);
  });
});

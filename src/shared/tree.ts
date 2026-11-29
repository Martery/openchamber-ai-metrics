export type TreeSourceNode = {
  id: string;
  parentId: string | null;
  archived?: boolean;
  deleted?: boolean;
};

export type ResolvedTree = {
  rootId: string;
  marker: 'none' | 'orphan' | 'cycle';
  members: TreeSourceNode[];
  order: string[];
};

const DEPTH_GUARD = 64;

/** Resolve highest reachable ancestor; a cycle or missing parent makes the selected node its own root. */
export function resolveRoot(selectedId: string, byId: Map<string, TreeSourceNode>): { rootId: string; marker: 'none' | 'orphan' | 'cycle' } {
  let current = selectedId;
  const visited = new Set<string>([current]);
  for (let depth = 0; depth < DEPTH_GUARD; depth += 1) {
    const node = byId.get(current);
    if (!node || !node.parentId) return { rootId: current, marker: node ? 'none' : 'orphan' };
    if (visited.has(node.parentId)) return { rootId: current, marker: 'cycle' };
    visited.add(node.parentId);
    current = node.parentId;
  }
  return { rootId: current, marker: 'cycle' };
}

export function collectTree(selectedId: string, nodes: TreeSourceNode[], includeArchived: boolean): ResolvedTree {
  const byId = new Map(nodes.filter((n) => includeArchived || !n.archived).map((n) => [n.id, n]));
  const { rootId, marker } = resolveRoot(selectedId, byId);
  const children = new Map<string, TreeSourceNode[]>();
  for (const node of byId.values()) {
    if (!node.parentId || node.parentId === node.id) continue;
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
  const order: string[] = [];
  const seen = new Set<string>();
  const queue: Array<{ id: string; depth: number; marker: 'none' | 'orphan' | 'cycle' }> = [{ id: rootId, depth: 0, marker }];
  const members: TreeSourceNode[] = [];
  while (queue.length > 0) {
    const item = queue.shift()!;
    if (seen.has(item.id) || item.depth > DEPTH_GUARD) continue;
    seen.add(item.id);
    const node = byId.get(item.id) ?? nodes.find((n) => n.id === item.id);
    if (!node) continue;
    members.push(node);
    order.push(node.id);
    const kids = children.get(item.id) ?? [];
    // Descendants of a deleted parent still count, but are tombstoned in DTOs.
    for (const child of kids) queue.push({ id: child.id, depth: item.depth + 1, marker: 'none' });
  }
  return { rootId, marker, members, order };
}

export function treeIndexedSteps(sessionId: string, tree: ResolvedTree, indexedBySession: Map<string, number>): number {
  if (!tree.order.includes(sessionId)) return indexedBySession.get(sessionId) ?? 0;
  return tree.order.reduce((sum, id) => sum + (indexedBySession.get(id) ?? 0), 0);
}

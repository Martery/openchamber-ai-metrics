/** Fake-upstream session fixture shared by the harness and contract tests. */

export const LIVE = 'ses_live';
export const BULK = 'ses_bulk';
export const COLD_COUNT = 240;
export const CACHED_CHILDREN_COUNT = 24;

export const CACHED_CHILDREN = Array.from(
  { length: CACHED_CHILDREN_COUNT }, (_, i) => `ses_cached_child_${i}`
);
const COLD = Array.from({ length: COLD_COUNT }, (_, i) => `ses_cold_${i}`);
const ROOTS = [LIVE, BULK, ...COLD]; // 242 roots
const BACKFILL_ROOTS = [LIVE, BULK];

const node = (id, parentID = null) => ({
  id, parentID, projectID: 'perf_project', time: { created: 100, updated: 200 }
});

/** parentID=null yields roots; non-null yields only that root's explicit children. */
export function perfSessionList(parentID, backfillOnly = false) {
  if (parentID === null || parentID === undefined) {
    return (backfillOnly ? BACKFILL_ROOTS : ROOTS).map((id) => node(id));
  }
  // The all-root fixture has no children; only the populated fixture does.
  if (backfillOnly) return [];
  if (parentID === LIVE) return CACHED_CHILDREN.map((id) => node(id, LIVE));
  return [];
}

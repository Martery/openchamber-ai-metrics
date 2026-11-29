export const LIVE: string;
export const BULK: string;
export const COLD_COUNT: number;
export const CACHED_CHILDREN_COUNT: number;
export const CACHED_CHILDREN: string[];
export function perfSessionList(parentID: string | null | undefined, backfillOnly?: boolean): Array<{
  id: string;
  parentID: string | null;
  projectID: string;
  time: { created: number; updated: number };
}>;

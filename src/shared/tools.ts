export type ToolRecord = {
  messageId?: string;
  name: string | null;
  createdAt: number | null;
  ranAt: number | null;
  completedAt: number | null;
  status: string | null;
  executed: number;
  errorType: string | null;
};

export type ToolStats = {
  name: string;
  calls: number;
  executed: number;
  completed: number;
  failed: number;
  unfinished: number;
  successRate: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  cumulativeRunMs: number;
};

/** Nearest-rank percentile; no value when the cohort is empty. */
export function nearestRank(values: number[], percentile: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((percentile / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

export function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  const sorted = intervals.filter(([a, b]) => b >= a).sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const interval of sorted) {
    const last = merged[merged.length - 1];
    if (!last || interval[0] > last[1]) merged.push([interval[0], interval[1]]);
    else last[1] = Math.max(last[1], interval[1]);
  }
  return merged;
}

export function unionMs(intervals: Array<[number, number]>): number {
  return mergeIntervals(intervals).reduce((sum, [a, b]) => sum + (b - a), 0);
}

export function clipInterval(interval: [number, number], from: number, to: number): [number, number] | null {
  const start = Math.max(interval[0], from);
  const end = Math.min(interval[1], to);
  return end >= start ? [start, end] : null;
}

export type StepToolOccupied = {
  totalUnionMs: number;
  totalAvailable: boolean;
  afterStreamUnionMs: number | null;
  otherAfterStreamMs: number | null;
  residualAvailable: boolean;
};

/** Tool occupancy for one step. Residual is unavailable if an executed tool with
 * missing/invalid timing could overlap [streamed, completed]. */
export function stepToolOccupied(tools: ToolRecord[], streamed: number | null, completed: number | null): StepToolOccupied {
  const valid: Array<[number, number]> = [];
  let unresolvedCouldOverlap = false;
  for (const tool of tools) {
    if (tool.executed !== 1) continue;
    if (tool.ranAt !== null && tool.completedAt !== null && tool.completedAt >= tool.ranAt) {
      valid.push([tool.ranAt, tool.completedAt]);
    } else if (streamed !== null && completed !== null) {
      const candidateStart = tool.ranAt ?? tool.createdAt;
      const candidateEnd = tool.completedAt ?? completed;
      if (candidateStart === null || candidateEnd < streamed) continue;
      unresolvedCouldOverlap = true;
    } else {
      unresolvedCouldOverlap = true;
    }
  }
  // The union of valid tool runs is retained even when some timing is missing;
  // only the after-stream residual is invalidated by an overlapping unresolved call.
  const totalUnionMs = unionMs(valid);
  const totalAvailable = !unresolvedCouldOverlap;
  if (streamed === null || completed === null || completed < streamed || unresolvedCouldOverlap) {
    return { totalUnionMs, totalAvailable, afterStreamUnionMs: null, otherAfterStreamMs: null, residualAvailable: false };
  }
  const clipped = valid.map((interval) => clipInterval(interval, streamed, completed)).filter((v): v is [number, number] => !!v);
  const afterStreamUnionMs = unionMs(clipped);
  return {
    totalUnionMs,
    totalAvailable,
    afterStreamUnionMs,
    otherAfterStreamMs: Math.max(0, completed - streamed - afterStreamUnionMs),
    residualAvailable: true
  };
}

export function toolBreakdown(tools: ToolRecord[]): ToolStats[] {
  const groups = new Map<string, ToolRecord[]>();
  for (const tool of tools) {
    const name = tool.name ?? 'Unknown';
    const list = groups.get(name) ?? [];
    list.push(tool);
    groups.set(name, list);
  }
  return [...groups.entries()].map(([name, rows]) => {
    const executedRows = rows.filter((tool) => tool.executed === 1);
    const durations = executedRows
      .filter((tool) => tool.ranAt !== null && tool.completedAt !== null && tool.completedAt >= tool.ranAt)
      .map((tool) => tool.completedAt! - tool.ranAt!);
    const completed = executedRows.filter((tool) => tool.status === 'completed').length;
    const failed = executedRows.filter((tool) => tool.status === 'error' || tool.errorType !== null).length;
    const unfinished = rows.length - completed - failed;
    return {
      name,
      calls: rows.length,
      executed: executedRows.length,
      completed,
      failed,
      unfinished,
      successRate: completed + failed > 0 ? completed / (completed + failed) : null,
      p50Ms: nearestRank(durations, 50),
      p95Ms: nearestRank(durations, 95),
      cumulativeRunMs: durations.reduce((sum, value) => sum + value, 0)
    };
  }).sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
}

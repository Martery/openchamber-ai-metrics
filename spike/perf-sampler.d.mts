export function validatedSample(
  sample: unknown,
  phase: string
): { at: number; phase: string; cpu: number; rss: number; pid: number; batchKind: string; batchIndex: number };

export function maxHintRates(
  hints: Array<{ at?: number; chars?: number; sessionId?: string }>
): { maxHintsPerSecond: number; maxHintCharsPerSecond: number; maxHintsPerRootPerSecond: number };

export function createSamplerContext(spec: {
  pid: number; phase: string; bucket: any[]; batchKind: string; batchIndex: number;
}): {
  pid: number; phase: string; bucket: any[]; batchKind: string; batchIndex: number;
  active: boolean; previous: any; promise: any; samples: number;
};

export function sampleForContext(
  ctx: { pid: number; phase: string; batchKind: string; batchIndex: number; previous: any },
  at: number,
  counters: { cpu: number; rss: number }
): { at: number; phase: string; cpu: number; rss: number; pid: number; batchKind: string; batchIndex: number };

export function pushContextSample(ctx: any, sample: any): void;

export function batchStats(
  samples: Array<{ at: number; pid: number; batchKind: string; batchIndex: number; phase: string; cpu: number; rss: number }>,
  startRss?: number | null,
  endRss?: number | null
): {
  pid: number | null;
  batchKind: string | null;
  batchIndex: number | null;
  sampleCount: number;
  startRssBytes: number | null;
  endRssBytes: number | null;
  peakRssBytes: number | null;
  cpuFraction: number | null;
  elapsedSeconds: number;
  processes: Array<{ key: string; pid: number; samples: number; cpuFraction: number | null }>;
};
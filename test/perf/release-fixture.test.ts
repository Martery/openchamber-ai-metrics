import { describe, expect, it } from 'vitest';
import { validatedSample, batchStats } from '../../spike/perf-sampler.mjs';
import { isExactRelease } from '../../spike/perf-release.mjs';
import { perfSessionList, CACHED_CHILDREN_COUNT } from '../../spike/perf-fixture.mjs';

const config = { diagnostic: false, idleSeconds: 60, liveSeconds: 300, backfillReps: 3, cooldownMs: 2500 };
const raw = () => ({
  cachedLatenciesMs: Array(240).fill(1), coldLatenciesMs: Array(240).fill(1),
  serviceFinalMs: Array(117).fill(1), panelRenderMs: Array(117).fill(1),
  panelObserver: { booted: true, seededIndexedSteps: 5 },
  backfillRuns: Array.from({ length: 3 }, () => ({ commitedPages: 500, indexedSteps: 2500 })),
  batches: [
    { kind: 'live', pid: 1, batchKind: 'live', batchIndex: 0, peakRssBytes: 100 },
    ...[0, 1, 2].map((i) => ({ kind: 'backfill', pid: 10 + i, batchKind: 'backfill', batchIndex: i, peakRssBytes: 100 }))
  ],
  panelBatches: [
    ...Array.from({ length: 24 }, (_, i) => ({ kind: 'cached', pid: 100 + i, batchKind: 'cached', batchIndex: i * 10, peakRssBytes: 100 })),
    ...Array.from({ length: 4 }, (_, i) => ({ kind: 'cold', pid: 200 + i, batchKind: 'cold', batchIndex: i * 60, peakRssBytes: 100 }))
  ]
});

describe('perf fixture, sampler tags and exact release evaluator', () => {
  it('honors parentID: 242 roots, explicit children, [] for unknown parents', () => {
    expect(perfSessionList(null)).toHaveLength(242);
    expect(perfSessionList('ses_live')).toHaveLength(CACHED_CHILDREN_COUNT);
    expect(perfSessionList('ses_unknown')).toEqual([]);
    expect(perfSessionList(null, true)).toHaveLength(2);
    expect(perfSessionList('ses_live', true)).toEqual([]); // all-root fixture returns [] for non-null
  });

  it('preserves tags and resets CPU state on PID/kind/index changes', () => {
    const samples = [
      validatedSample({ cpu: 1, rss: 100, at: 0, pid: 1, batchKind: 'cached', batchIndex: 0 }, 'panel'),
      validatedSample({ cpu: 2, rss: 110, at: 1000, pid: 1, batchKind: 'cached', batchIndex: 0 }, 'panel'),
      validatedSample({ cpu: 0.1, rss: 100, at: 2000, pid: 2, batchKind: 'cached', batchIndex: 10 }, 'panel'),
      validatedSample({ cpu: 0.4, rss: 120, at: 3000, pid: 2, batchKind: 'cached', batchIndex: 10 }, 'panel')
    ];
    expect(samples.every((s) => s.pid && s.batchKind && s.batchIndex >= 0)).toBe(true);
    const stats = batchStats(samples, 90, 130);
    expect(stats.pid).toBe(1);
    expect(stats.peakRssBytes).toBe(130); // endpoint peak
    expect(stats.processes).toHaveLength(2);
    expect(stats.processes[0].cpuFraction).toBeCloseTo(1, 6);
    expect(stats.processes[1].cpuFraction).toBeCloseTo(0.3, 6);
  });

  it('rejects reduced workloads, missing tags and diagnostic overrides', () => {
    expect(isExactRelease({ config, raw: raw() })).toBe(true);
    const reduced = raw(); reduced.cachedLatenciesMs = Array(100).fill(1);
    expect(isExactRelease({ config, raw: reduced })).toBe(false);
    const untagged = raw() as any; untagged.panelBatches[0] = { ...untagged.panelBatches[0], pid: undefined };
    expect(isExactRelease({ config, raw: untagged })).toBe(false);
    expect(isExactRelease({ config: { ...config, diagnostic: true }, raw: raw() })).toBe(false);
    expect(isExactRelease({ config: { ...config, liveSeconds: 30 }, raw: raw() })).toBe(false);
  });
});

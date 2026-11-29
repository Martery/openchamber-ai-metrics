import { describe, expect, it } from 'vitest';
import { createSamplerContext, sampleForContext, pushContextSample, batchStats,
  validatedSample } from '../../spike/perf-sampler.mjs';
import { isExactRelease } from '../../spike/perf-release.mjs';

describe('per-batch sampler identity isolation', () => {
  it('pins PID/kind/index/phase so a later child never enters an earlier bucket', () => {
    const liveBucket: any[] = [];
    const panelBucket: any[] = [];
    const live = createSamplerContext({ pid: 100, phase: 'live', bucket: liveBucket, batchKind: 'live', batchIndex: 0 });
    const panel = createSamplerContext({ pid: 200, phase: 'panel', bucket: panelBucket, batchKind: 'cached', batchIndex: 10 });

    pushContextSample(live, sampleForContext(live, 1000, { cpu: 1, rss: 100 }));
    pushContextSample(live, sampleForContext(live, 3000, { cpu: 2, rss: 110 }));
    pushContextSample(panel, sampleForContext(panel, 2000, { cpu: 0.1, rss: 100 }));
    pushContextSample(panel, sampleForContext(panel, 4000, { cpu: 0.4, rss: 120 }));

    expect(liveBucket.every((s) => s.pid === 100 && s.phase === 'live' && s.batchKind === 'live' && s.batchIndex === 0)).toBe(true);
    expect(panelBucket.every((s) => s.pid === 200 && s.phase === 'panel' && s.batchKind === 'cached' && s.batchIndex === 10)).toBe(true);
    expect(liveBucket).toHaveLength(2);
    expect(panelBucket).toHaveLength(2);

    const liveStats = batchStats(liveBucket);
    expect(liveStats.pid).toBe(100);
    expect(liveStats.peakRssBytes).toBe(110);
    expect(liveStats.cpuFraction).toBeCloseTo(0.5, 6); // (2-1)/2 s
    expect(liveStats.processes).toHaveLength(1);
  });

  it('rejects a sample whose identity does not match the destination context', () => {
    const bucket: any[] = [];
    const ctx = createSamplerContext({ pid: 1, phase: 'live', bucket, batchKind: 'live', batchIndex: 0 });
    const foreign = validatedSample({ at: 1, pid: 2, batchKind: 'cached', batchIndex: 0, cpu: 0, rss: 10 }, 'panel');
    expect(() => pushContextSample(ctx, foreign)).toThrow(/identity does not match/);
    expect(bucket).toHaveLength(0);
    expect(() => createSamplerContext({ pid: 0, phase: 'live', bucket, batchKind: 'live', batchIndex: 0 })).toThrow(/invalid context pid/);
  });

  it('peak includes both endpoint RSS readings, not just periodic samples', () => {
    const bucket: any[] = [];
    const ctx = createSamplerContext({ pid: 7, phase: 'backfill', bucket, batchKind: 'backfill', batchIndex: 2 });
    pushContextSample(ctx, sampleForContext(ctx, 0, { cpu: 0, rss: 100 }));
    pushContextSample(ctx, sampleForContext(ctx, 1000, { cpu: 0.2, rss: 90 }));
    const stats = batchStats([...bucket], 80, 130);
    expect(stats.peakRssBytes).toBe(130);
    expect(stats.startRssBytes).toBe(80);
    expect(stats.endRssBytes).toBe(130);
    expect(stats.batchIndex).toBe(2);
  });

  it('live summary derives only from the live batch; later panel children are excluded', () => {
    // Simulate the harness derivation: live batch + later panel child samples
    // sharing the same panel sample array must not contaminate live summary.
    const liveBucket = [validatedSample({ at: 0, pid: 100, batchKind: 'live', batchIndex: 0, cpu: 0, rss: 100 }, 'live')];
    const panelBucket = [validatedSample({ at: 0, pid: 200, batchKind: 'cached', batchIndex: 0, cpu: 0, rss: 900 }, 'panel')];
    const liveBatch = batchStats(liveBucket);
    const liveRss = { peakBytes: liveBatch.peakRssBytes, currentBytes: liveBatch.endRssBytes };
    expect(liveRss.peakBytes).toBe(100);
    expect(panelBucket.every((s) => s.pid !== liveBatch.pid)).toBe(true);
    expect(panelBucket.some((s) => s.rss === liveRss.peakBytes)).toBe(false);

    const raw = {
      cachedLatenciesMs: Array(240).fill(1), coldLatenciesMs: Array(240).fill(1),
      serviceFinalMs: Array(117).fill(1), panelRenderMs: Array(117).fill(1),
      panelObserver: { booted: true, seededIndexedSteps: 5 },
      backfillRuns: Array.from({ length: 3 }, () => ({ commitedPages: 500, indexedSteps: 2500 })),
      batches: [
        { kind: 'live', pid: 100, batchKind: 'live', batchIndex: 0 },
        ...[0, 1, 2].map((i) => ({ kind: 'backfill', pid: 300 + i, batchKind: 'backfill', batchIndex: i }))
      ],
      panelBatches: [
        ...Array.from({ length: 24 }, (_, i) => ({ kind: 'cached', pid: 200 + i, batchKind: 'cached', batchIndex: i * 10 })),
        ...Array.from({ length: 4 }, (_, i) => ({ kind: 'cold', pid: 500 + i, batchKind: 'cold', batchIndex: i * 60 }))
      ]
    };
    const config = { diagnostic: false, idleSeconds: 60, liveSeconds: 300, backfillReps: 3, cooldownMs: 2500 };
    expect(isExactRelease({ config, raw })).toBe(true);
    expect(raw.batches.find((b) => b.kind === 'live')!.pid).toBe(100);
  });
});

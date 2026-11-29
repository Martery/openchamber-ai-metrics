import { describe, expect, it } from 'vitest';
import { validatedSample, maxHintRates, batchStats } from '../../spike/perf-sampler.mjs';

/** Mirrors the §9.2 evaluator used by spike/perf-harness.mjs (pure, hermetic). */
const percentile = (values: number[], p: number): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};

const cpuFraction = (samples: Array<{ cpuDeltaSeconds?: number; elapsedSeconds?: number }>): number | null => {
  const pairs = samples.filter((s) => Number.isFinite(s.cpuDeltaSeconds) && Number.isFinite(s.elapsedSeconds) && (s.elapsedSeconds ?? 0) > 0);
  if (!pairs.length) return null;
  return pairs.reduce((sum, s) => sum + (s.cpuDeltaSeconds ?? 0), 0)
    / pairs.reduce((sum, s) => sum + (s.elapsedSeconds ?? 0), 0);
};

export const BUDGETS = {
  idleCpu: 0.002,
  liveCpu: 0.01,
  backfillCpu: 0.1,
  maxRssBytes: 64 * 1024 * 1024,
  cachedP95Ms: 250,
  coldP95Ms: 1000,
  eventToFinalP95Ms: 2000,
  minRequestsPerClass: 100,
  minEventObservations: 100
} as const;

describe('SPEC §9.2 resource budgets', () => {
  it('computes p95 without interpolation and CPU as a fraction of wall time', () => {
    expect(percentile([10, 1, 5, 3, 2], 95)).toBe(10);
    expect(percentile([], 95)).toBeNull();
    expect(cpuFraction([
      { cpuDeltaSeconds: 0.1, elapsedSeconds: 10 },
      { cpuDeltaSeconds: 0.2, elapsedSeconds: 10 }
    ])).toBeCloseTo(0.015, 6);
    expect(cpuFraction([{}])).toBeNull();
  });

  it('states all release budgets explicitly', () => {
    expect(BUDGETS).toEqual({
      idleCpu: 0.002, liveCpu: 0.01, backfillCpu: 0.1,
      maxRssBytes: 67108864, cachedP95Ms: 250, coldP95Ms: 1000,
      eventToFinalP95Ms: 2000, minRequestsPerClass: 100, minEventObservations: 100
    });
  });
});

describe('§9.2 sampler fail-closed rules', () => {
  it('rejects missing, non-numeric, negative and zero OS counters', () => {
    for (const sample of [undefined, { cpu: NaN, rss: 100 }, { cpu: 0, rss: 0 }, { cpu: -1, rss: 100 }, { cpu: 1, rss: 'x' }]) {
      expect(() => validatedSample(sample, 'idle')).toThrow(/invalid OS counters/);
    }
  });

  it('rejects unknown phases and accepts a valid sample', () => {
    expect(() => validatedSample({ cpu: 0.1, rss: 1024 }, 'unknown')).toThrow(/invalid sampler phase/);
    expect(validatedSample({ cpu: 0.1, rss: 1024, at: 5, pid: 42, batchKind: 'backfill', batchIndex: 0 }, 'backfill'))
      .toMatchObject({ cpu: 0.1, rss: 1024, at: 5, phase: 'backfill', pid: 42, batchKind: 'backfill', batchIndex: 0 });
  });

  it('enforces hint-rate limits from per-second windows', () => {
    const hints = [
      { at: 1000, chars: 100 }, { at: 1500, chars: 100 }, { at: 2900, chars: 100 },
      { at: 4000, chars: 200000 }, { at: 4100, chars: 60000 }
    ];
    const rates = maxHintRates(hints);
    expect(rates.maxHintsPerSecond).toBe(2);
    expect(rates.maxHintCharsPerSecond).toBe(260000);
    expect(rates.maxHintsPerRootPerSecond).toBe(2);
    const overLimit = maxHintRates(Array.from({ length: 31 }, (_, i) => ({ at: 5000 + i, chars: 1 })));
    expect(overLimit.maxHintsPerSecond).toBe(31);
    expect(overLimit.maxHintsPerSecond).toBeGreaterThan(30); // harness fails closed on this
  });
});

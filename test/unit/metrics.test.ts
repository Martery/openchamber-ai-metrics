import { describe, expect, it } from 'vitest';
import { aggregateSteps, stepRates, stepTiming, stepTokens } from '../../src/shared/metrics';
import { measure } from '../../src/shared/coverage';
import type { StepTiming, TokenFields } from '../../src/shared/contracts';

const goldenTokens: TokenFields = {
  input: 1000, output: 400, reasoning: 100, cacheRead: 300, cacheWrite: 100
};
const goldenTiming: StepTiming = {
  created: 1000, firstToken: 1500, streamed: 3500, completed: 5000
};

describe('golden assistant step (SPEC 20.1)', () => {
  it('computes exact token, time and rate values', () => {
    const tokens = stepTokens(goldenTokens);
    expect(tokens.promptTokens).toBe(1400);
    expect(tokens.generatedTokens).toBe(500);
    expect(tokens.totalTokens).toBe(1900);
    expect(tokens.cacheHitRate!).toBeCloseTo(300 / 1400, 10);

    const timing = stepTiming(goldenTiming);
    expect(timing.ttftMs).toBe(500);
    expect(timing.streamMs).toBe(2000);
    expect(timing.afterStreamMs).toBe(1500);
    expect(timing.wallMs).toBe(4000);
    expect(timing.invalidCount).toBe(0);

    const rates = stepRates(goldenTokens, goldenTiming);
    expect(rates.generatedTps).toBe(250);
    expect(rates.visibleTps).toBe(200);
    expect(rates.dataQualityCount).toBe(0);
  });

  it('matches the aggregate for a single step', () => {
    const a = aggregateSteps([{ tokens: goldenTokens, timing: goldenTiming }]);
    expect(a.totalTokens.value).toBe(1900);
    expect(a.totalTokens.coverage).toEqual({ known: 1, total: 1, complete: true });
    expect(a.avgTtftMs.value).toBe(500);
    expect(a.streamMs.value).toBe(2000);
    expect(a.afterStreamMs.value).toBe(1500);
    expect(a.generatedTps.value).toBe(250);
    expect(a.visibleTps.value).toBe(200);
    expect(a.cacheHitRate.value!).toBeCloseTo(300 / 1400, 10);
    expect(a.dataQualityCount).toBe(0);
  });
});

describe('matched cohorts and coverage', () => {
  it('keeps generated, visible, cache and stream cohorts independent', () => {
    const rows = [
      { tokens: goldenTokens, timing: goldenTiming },
      {
        tokens: { input: 100, output: 50, reasoning: null, cacheRead: 20, cacheWrite: 0 },
        timing: goldenTiming
      }
    ];
    const a = aggregateSteps(rows);
    expect(a.generatedTps.coverage).toMatchObject({ known: 1, total: 2 });
    expect(a.visibleTps.coverage).toMatchObject({ known: 2, total: 2 });
    expect(a.cacheHitRate.coverage).toMatchObject({ known: 2, total: 2 });
    expect(a.streamMs.coverage).toMatchObject({ known: 2, total: 2 });
    expect(a.generatedTps.value).toBe(250);
    expect(a.visibleTps.value).toBeCloseTo((400 + 50) / 4, 10); // ratio of sums, not mean of rates
    // Step 2 has missing reasoning but is cache-valid: it must contribute numerator and denominator.
    expect(a.cacheHitRate.value).toBeCloseTo((300 + 20) / (1400 + 120), 10);
  });

  it('counts a valid zero-duration stream in stream coverage but not in TPS coverage', () => {
    const timing: StepTiming = { created: 1000, firstToken: 1500, streamed: 1500, completed: 5000 };
    const a = aggregateSteps([{ tokens: goldenTokens, timing }]);
    expect(a.streamMs.value).toBe(0);
    expect(a.streamMs.coverage).toMatchObject({ known: 1, total: 1 });
    expect(a.generatedTps.value).toBeNull();
    expect(a.generatedTps.coverage).toMatchObject({ known: 0, total: 1 });
  });
});

describe('cost coverage and zero cost', () => {
  it('reports cost-known steps over eligible steps and keeps explicit zero distinct from missing', () => {
    const partial = measure(0.02, 1, 3, false);
    expect(partial.value).toBe(0.02);
    expect(partial.coverage).toEqual({ known: 1, total: 3, complete: false });
    const zero = measure(0, 1, 1, true);
    expect(zero.value).toBe(0); // recorded $0.00, not unavailable
    const missing = measure<number>(null, 0, 1, false);
    expect(missing.value).toBeNull();
    expect(missing.coverage.complete).toBe(false);
  });
});

describe('invalid and missing measurements', () => {
  it('returns unavailable instead of negative or infinite values', () => {
    const t: StepTiming = { created: 1000, firstToken: 900, streamed: 3500, completed: 3000 };
    const timing = stepTiming(t);
    expect(timing.ttftMs).toBeNull();
    expect(timing.streamMs).toBeNull();
    expect(timing.invalidCount).toBeGreaterThan(0);
  });

  it('omits TPS when stream duration is zero and counts anomalous rates', () => {
    const t: StepTiming = { created: 1000, firstToken: 1500, streamed: 1500, completed: 5000 };
    expect(stepRates(goldenTokens, t).generatedTps).toBeNull();

    const fast: StepTiming = { created: 0, firstToken: 1, streamed: 2, completed: 3 };
    const rates = stepRates(goldenTokens, fast);
    expect(rates.generatedTps).toBeNull();
    expect(rates.dataQualityCount).toBeGreaterThan(0);
  });

  it('keeps missing token fields unavailable rather than zero', () => {
    const tokens: TokenFields = {
      input: 1000, output: 400, reasoning: null, cacheRead: 300, cacheWrite: 100
    };
    expect(stepTokens(tokens).generatedTokens).toBeNull();
    expect(aggregateSteps([{ tokens, timing: goldenTiming }]).generatedTps.value).toBeNull();
  });
});

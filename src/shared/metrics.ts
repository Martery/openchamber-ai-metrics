import type { StepRates, StepTiming, TokenFields, Measure } from './contracts';
import { measure } from './coverage';

export type TokensView = {
  promptTokens: number | null;
  generatedTokens: number | null;
  totalTokens: number | null;
  cacheHitRate: number | null;
};

const num = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

export function stepTokens(tokens: TokenFields): TokensView {
  const { input, output, reasoning, cacheRead, cacheWrite } = tokens;
  const prompt = num(input) && num(cacheRead) && num(cacheWrite)
    ? input + cacheRead + cacheWrite : null;
  const generated = num(output) && num(reasoning) ? output + reasoning : null;
  const total = prompt !== null && generated !== null ? prompt + generated : null;
  const cacheHitRate = prompt !== null && prompt > 0 && num(cacheRead) ? cacheRead / prompt : null;
  return { promptTokens: prompt, generatedTokens: generated, totalTokens: total, cacheHitRate };
}

export type TimingView = {
  wallMs: number | null;
  ttftMs: number | null;
  streamMs: number | null;
  afterStreamMs: number | null;
  invalidCount: number;
};

export function stepTiming(t: StepTiming): TimingView {
  let invalidCount = 0;
  const bad = () => { invalidCount += 1; };
  const { created: C, firstToken: F, streamed: S, completed: E } = t;
  if (!num(C)) { bad(); return { wallMs: null, ttftMs: null, streamMs: null, afterStreamMs: null, invalidCount }; }
  const wall = num(E) && E >= C ? E - C : null;
  if (num(E) && E < C) bad();
  const ttft = num(F) && F >= C && (!num(E) || F <= E) ? F - C : null;
  if (num(F) && (F < C || (num(E) && F > E))) bad();
  const stream = num(F) && num(S) && S >= F && (!num(E) || S <= E) ? S - F : null;
  if (num(F) && num(S) && (S < F || (num(E) && S > E))) bad();
  const after = num(S) && num(E) && E >= S ? E - S : null;
  if (num(S) && num(E) && E < S) bad();
  return { wallMs: wall, ttftMs: ttft, streamMs: stream, afterStreamMs: after, invalidCount };
}

export function stepRates(tokens: TokenFields, timing: StepTiming): StepRates & { wallMs: number | null } {
  const timingView = stepTiming(timing);
  const stream = timingView.streamMs;
  const makeRate = (value: number | null): number | null => {
    if (value === null || stream === null || stream <= 0) return null;
    const rate = value / (stream / 1000);
    if (!Number.isFinite(rate) || rate > 5000) return null;
    return rate;
  };
  const generated = num(tokens.output) && num(tokens.reasoning) ? tokens.output + tokens.reasoning : null;
  let dataQualityCount = timingView.invalidCount;
  if (stream !== null && stream > 0) {
    if (generated !== null && generated / (stream / 1000) > 5000) dataQualityCount += 1;
    if (num(tokens.output) && tokens.output / (stream / 1000) > 5000) dataQualityCount += 1;
  }
  return {
    wallMs: timingView.wallMs,
    ttftMs: timingView.ttftMs,
    streamMs: stream,
    afterStreamMs: timingView.afterStreamMs,
    generatedTps: makeRate(generated),
    visibleTps: makeRate(num(tokens.output) ? tokens.output : null),
    dataQualityCount
  };
}

export type AggregateInput = { tokens: TokenFields; timing: StepTiming };

export type AggregateResult = {
  generatedTokens: Measure<number>;
  totalTokens: Measure<number>;
  inputTokens: Measure<number>;
  outputTokens: Measure<number>;
  reasoningTokens: Measure<number>;
  cacheReadTokens: Measure<number>;
  cacheWriteTokens: Measure<number>;
  cacheHitRate: Measure<number>;
  avgTtftMs: Measure<number>;
  streamMs: Measure<number>;
  afterStreamMs: Measure<number>;
  generatedTps: Measure<number>;
  visibleTps: Measure<number>;
  dataQualityCount: number;
};

export function aggregateSteps(rows: AggregateInput[], historyComplete = true): AggregateResult {
  let inputSum = 0, outputSum = 0, reasoningSum = 0, readSum = 0, writeSum = 0;
  let fullInputSum = 0, fullOutputSum = 0, fullReasoningSum = 0, fullReadSum = 0, fullWriteSum = 0;
  let tokensKnown = 0;
  let inputKnown = 0, outputKnown = 0, reasoningKnown = 0, readKnown = 0, writeKnown = 0;
  let cacheKnown = 0, cacheDenominator = 0, cacheReadSum = 0;
  let ttftSum = 0, ttftCount = 0;
  // Stream coverage includes valid zero-duration streams; rate cohorts require duration > 0.
  let streamSum = 0, streamCount = 0;
  let generatedStreamSum = 0, generatedTokenSum = 0, generatedCount = 0;
  let generatedTokenTotal = 0, generatedTokenKnown = 0;
  let visibleStreamSum = 0, visibleTokenSum = 0, visibleCount = 0;
  let afterSum = 0, afterCount = 0;
  let dataQualityCount = 0;

  for (const row of rows) {
    const t = row.tokens;
    // Per-field cohorts keep the split honest when only some token fields exist.
    if (num(t.input)) { inputSum += t.input; inputKnown += 1; }
    if (num(t.output)) { outputSum += t.output; outputKnown += 1; }
    if (num(t.reasoning)) { reasoningSum += t.reasoning; reasoningKnown += 1; }
    if (num(t.cacheRead)) { readSum += t.cacheRead; readKnown += 1; }
    if (num(t.cacheWrite)) { writeSum += t.cacheWrite; writeKnown += 1; }
    if (num(t.input) && num(t.output) && num(t.reasoning) && num(t.cacheRead) && num(t.cacheWrite)) {
      // Headline totals remain a fully-known cohort, unchanged from the old contract.
      fullInputSum += t.input; fullOutputSum += t.output; fullReasoningSum += t.reasoning;
      fullReadSum += t.cacheRead; fullWriteSum += t.cacheWrite;
      tokensKnown += 1;
    }
    if (num(t.input) && num(t.cacheRead) && num(t.cacheWrite) && t.input + t.cacheRead + t.cacheWrite > 0) {
      cacheDenominator += t.input + t.cacheRead + t.cacheWrite;
      cacheReadSum += t.cacheRead; // numerator comes from the same cache-valid cohort
      cacheKnown += 1;
    }

    const timing = stepTiming(row.timing);
    dataQualityCount += timing.invalidCount;
    if (timing.ttftMs !== null) { ttftSum += timing.ttftMs; ttftCount += 1; }
    if (timing.streamMs !== null) { streamSum += timing.streamMs; streamCount += 1; }
    if (timing.afterStreamMs !== null) { afterSum += timing.afterStreamMs; afterCount += 1; }
    if (num(t.output) && num(t.reasoning)) {
      generatedTokenTotal += t.output + t.reasoning;
      generatedTokenKnown += 1;
    }

    if (timing.streamMs !== null && timing.streamMs > 0) {
      const rates = stepRates(t, row.timing);
      dataQualityCount += Math.max(0, rates.dataQualityCount - timing.invalidCount);
      if (rates.generatedTps !== null) {
        generatedStreamSum += timing.streamMs;
        generatedTokenSum += (t.output ?? 0) + (t.reasoning ?? 0);
        generatedCount += 1;
      }
      if (rates.visibleTps !== null) {
        visibleStreamSum += timing.streamMs;
        visibleTokenSum += t.output ?? 0;
        visibleCount += 1;
      }
    }
  }

  const total = rows.length;
  const prompt = tokensKnown ? fullInputSum + fullReadSum + fullWriteSum : null;
  const generated = tokensKnown ? fullOutputSum + fullReasoningSum : null;
  const generatedTpsValue = generatedCount > 0 && generatedStreamSum > 0 ? generatedTokenSum / (generatedStreamSum / 1000) : null;
  const visibleTpsValue = visibleCount > 0 && visibleStreamSum > 0 ? visibleTokenSum / (visibleStreamSum / 1000) : null;
  const cacheRate = cacheKnown > 0 && cacheDenominator > 0 ? cacheReadSum / cacheDenominator : null;

  return {
    generatedTokens: measure(generatedTokenKnown > 0 ? generatedTokenTotal : null, generatedTokenKnown, total, historyComplete),
    totalTokens: measure(prompt !== null && generated !== null ? prompt + generated : null, tokensKnown, total, historyComplete),
    inputTokens: measure(inputKnown > 0 ? inputSum : null, inputKnown, total, historyComplete && inputKnown === total),
    outputTokens: measure(outputKnown > 0 ? outputSum : null, outputKnown, total, historyComplete && outputKnown === total),
    reasoningTokens: measure(reasoningKnown > 0 ? reasoningSum : null, reasoningKnown, total, historyComplete && reasoningKnown === total),
    cacheReadTokens: measure(readKnown > 0 ? readSum : null, readKnown, total, historyComplete && readKnown === total),
    cacheWriteTokens: measure(writeKnown > 0 ? writeSum : null, writeKnown, total, historyComplete && writeKnown === total),
    cacheHitRate: measure(cacheRate, cacheKnown, total, historyComplete),
    avgTtftMs: measure(ttftCount ? ttftSum / ttftCount : null, ttftCount, total, historyComplete),
    streamMs: measure(streamCount ? streamSum : null, streamCount, total, historyComplete),
    afterStreamMs: measure(afterCount ? afterSum : null, afterCount, total, historyComplete),
    generatedTps: measure(generatedTpsValue, generatedCount, total, historyComplete),
    visibleTps: measure(visibleTpsValue, visibleCount, total, historyComplete),
    dataQualityCount
  };
}

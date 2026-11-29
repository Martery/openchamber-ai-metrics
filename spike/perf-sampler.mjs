/** Pure validation/statistics helpers shared by the §9.2 harness and its tests. */

const validTag = (value) => typeof value === 'string' && value.length > 0;

/** Fail closed on missing/invalid OS counters or missing per-sample identity. */
export function validatedSample(sample, phase) {
  const cpu = Number(sample?.cpu);
  const rss = Number(sample?.rss);
  if (!Number.isFinite(cpu) || cpu < 0 || !Number.isFinite(rss) || rss <= 0) {
    throw new Error(`invalid OS counters for phase ${phase}: cpu=${sample?.cpu} rss=${sample?.rss}`);
  }
  if (typeof phase !== 'string' || !['idle', 'live', 'panel', 'backfill'].includes(phase)) {
    throw new Error(`invalid sampler phase: ${phase}`);
  }
  const pid = Number(sample?.pid);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`missing/invalid sample PID: ${sample?.pid}`);
  if (!validTag(sample?.batchKind)) throw new Error(`missing batchKind: ${sample?.batchKind}`);
  if (!Number.isInteger(sample?.batchIndex) || sample.batchIndex < 0) {
    throw new Error(`missing/invalid batchIndex: ${sample?.batchIndex}`);
  }
  return {
    at: sample.at ?? Date.now(), phase, pid, batchKind: sample.batchKind,
    batchIndex: sample.batchIndex, cpu, rss
  };
}

/** An immutable per-batch sampling identity. Loop state is local to the context,
 * so a later PID/phase can never write into an earlier phase's bucket. */
export function createSamplerContext({ pid, phase, bucket, batchKind, batchIndex }) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`invalid context pid: ${pid}`);
  if (!validTag(phase)) throw new Error(`invalid context phase: ${phase}`);
  if (!validTag(batchKind)) throw new Error(`invalid context batchKind: ${batchKind}`);
  if (!Number.isInteger(batchIndex) || batchIndex < 0) throw new Error(`invalid context batchIndex: ${batchIndex}`);
  if (!Array.isArray(bucket)) throw new Error('invalid context bucket');
  return { pid, phase, bucket, batchKind, batchIndex, active: false, previous: null, promise: null, samples: 0 };
}

/** Build each sample from the context's fixed identity, never from mutable globals. */
export function sampleForContext(ctx, at, counters) {
  const sample = validatedSample({
    at, pid: ctx.pid, batchKind: ctx.batchKind, batchIndex: ctx.batchIndex,
    cpu: counters.cpu, rss: counters.rss
  }, ctx.phase);
  if (ctx.previous) {
    sample.elapsedSeconds = (sample.at - ctx.previous.at) / 1000;
    sample.cpuDeltaSeconds = Math.max(0, sample.cpu - ctx.previous.cpu);
    if (sample.cpuDeltaSeconds === 0) sample.zeroCpuInterval = true;
  }
  return sample;
}

/** Fail closed if a sample's identity does not match its destination context. */
export function pushContextSample(ctx, sample) {
  if (sample.pid !== ctx.pid || sample.phase !== ctx.phase
    || sample.batchKind !== ctx.batchKind || sample.batchIndex !== ctx.batchIndex) {
    throw new Error('sample identity does not match sampler context');
  }
  ctx.bucket.push(sample);
  ctx.previous = sample;
  ctx.samples += 1;
}

const keyOf = (sample) => `${sample.pid}:${sample.batchKind}:${sample.batchIndex}:${sample.phase}`;

/**
 * Per-process/per-batch CPU accounting: previous state resets whenever the
 * PID, batch kind/index or phase changes. Peak includes both endpoint RSS
 * measurements as well as periodic samples.
 */
export function batchStats(samples, startRss = null, endRss = null) {
  const byKey = new Map();
  for (const sample of samples) {
    const key = keyOf(sample);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(sample);
  }
  let cpuDelta = 0, elapsed = 0, periodicPeak = 0;
  const processes = [];
  for (const [key, group] of byKey) {
    group.sort((a, b) => a.at - b.at);
    let previous = null;
    let groupCpu = 0, groupElapsed = 0;
    for (const sample of group) {
      periodicPeak = Math.max(periodicPeak, sample.rss);
      if (previous) {
        const deltaSeconds = (sample.at - previous.at) / 1000;
        if (deltaSeconds > 0) {
          groupElapsed += deltaSeconds;
          groupCpu += Math.max(0, sample.cpu - previous.cpu);
        }
      }
      previous = sample;
    }
    cpuDelta += groupCpu; elapsed += groupElapsed;
    processes.push({ key, pid: group[0].pid, samples: group.length, cpuFraction: groupElapsed > 0 ? groupCpu / groupElapsed : null });
  }
  const peaks = [periodicPeak, startRss, endRss].filter((value) => Number.isFinite(value));
  return {
    pid: samples[0]?.pid ?? null,
    batchKind: samples[0]?.batchKind ?? null,
    batchIndex: samples[0]?.batchIndex ?? null,
    sampleCount: samples.length,
    startRssBytes: Number.isFinite(startRss) ? startRss : (samples[0]?.rss ?? null),
    endRssBytes: Number.isFinite(endRss) ? endRss : (samples.at(-1)?.rss ?? null),
    peakRssBytes: peaks.length ? Math.max(...peaks) : null,
    cpuFraction: elapsed > 0 ? cpuDelta / elapsed : null,
    elapsedSeconds: elapsed,
    processes
  };
}

/** Highest per-second hint count/characters, including per-root counts. */
export function maxHintRates(hints) {
  const windows = new Map();
  const roots = new Map();
  for (const hint of hints) {
    const second = Math.floor(Number(hint.at ?? 0) / 1000);
    const window = windows.get(second) ?? { count: 0, chars: 0 };
    window.count += 1;
    window.chars += Number(hint.chars ?? 0);
    windows.set(second, window);
    const key = `${hint.sessionId ?? 'unknown'}:${second}`;
    roots.set(key, (roots.get(key) ?? 0) + 1);
  }
  let count = 0, chars = 0, perRoot = 0;
  for (const window of windows.values()) {
    count = Math.max(count, window.count);
    chars = Math.max(chars, window.chars);
  }
  for (const value of roots.values()) perRoot = Math.max(perRoot, value);
  return { maxHintsPerSecond: count, maxHintCharsPerSecond: chars, maxHintsPerRootPerSecond: perRoot };
}

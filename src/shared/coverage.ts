import type { Coverage, Measure } from './contracts';

export function coverage(known: number, total: number, historyComplete = true): Coverage {
  return { known, total, complete: known === total && historyComplete };
}

export function measure<T>(value: T | null, known: number, total: number, historyComplete = true): Measure<T> {
  return { value, coverage: coverage(known, total, historyComplete) };
}

export const unavailable = <T>(total = 0, historyComplete = false): Measure<T> =>
  measure<T>(null, 0, total, historyComplete);

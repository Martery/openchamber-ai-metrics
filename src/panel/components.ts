export { el } from './ui';

let activeLocale: string | null = null;

/** Host-provided locale; falls back to the browser/ICU default when absent. */
export function setLocale(locale: string | null | undefined): void {
  activeLocale = typeof locale === 'string' && locale.trim() ? locale : null;
}

export function locale(): string | undefined { return activeLocale ?? undefined; }

export function fmtUsd(value: number | null): string {
  if (value === null) return '—';
  const digits = Math.abs(value) < 1 && value !== 0 ? 4 : 2;
  return `$${value.toFixed(digits)}`;
}

export function fmtInt(value: number | null): string {
  return value === null ? '—' : Math.round(value).toLocaleString(activeLocale ?? undefined);
}

export function fmtMs(value: number | null): string {
  return value === null ? '—' : `${Math.round(value).toLocaleString(activeLocale ?? undefined)} ms`;
}

export function fmtRate(value: number | null): string {
  return value === null ? '—' : value.toLocaleString(activeLocale ?? undefined, {
    minimumFractionDigits: 1, maximumFractionDigits: 1
  });
}

export function fmtTime(epochMs: number, loc?: string): string {
  return new Date(epochMs).toLocaleTimeString(loc ?? activeLocale ?? undefined);
}

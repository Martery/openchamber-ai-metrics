import type { HostTokens, SummaryDTO } from '../shared/contracts';

const numberOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

/** Optional OpenChamber 2.8+ cumulative fields; absence on 2.7.3 is normal. */
export function readHostTokens(ctx: unknown): HostTokens | null {
  const session = (ctx as { session?: unknown } | null)?.session as Record<string, unknown> | undefined;
  const raw = session?.tokens;
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Record<string, unknown>;
  const tokens: HostTokens = {
    prompt: numberOrNull(source.prompt),
    output: numberOrNull(source.output),
    reasoning: numberOrNull(source.reasoning),
    cacheRead: numberOrNull(source.cacheRead),
    cacheWrite: numberOrNull(source.cacheWrite),
    cacheHitPercent: numberOrNull(source.cacheHitPercent)
  };
  // A field-less object is not a cumulative snapshot.
  return Object.values(tokens).every((value) => value === null) ? null : tokens;
}

export function hostTokenTotal(tokens: HostTokens | null): number | null {
  if (!tokens) return null;
  const values = [tokens.prompt, tokens.output, tokens.reasoning];
  if (values.some((value) => value === null)) return null;
  return (tokens.prompt ?? 0) + (tokens.output ?? 0) + (tokens.reasoning ?? 0);
}

/** Sum of all five token components, only when every field is known. */
export function allTokenTotal(values: Array<number | null | undefined>): number | null {
  if (values.some((value) => value === null || value === undefined || !Number.isFinite(value))) return null;
  return values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

/** Message-derived total from the token composition, never the cumulative headline. */
export function messageDerivedTotal(summary: SummaryDTO | null): number | null {
  if (!summary || !summary.historyCoverage.complete) return null;
  const composition = summary.tokenComposition;
  if (!composition) return null;
  const components = [
    composition.input, composition.output, composition.reasoning,
    composition.cacheRead, composition.cacheWrite
  ];
  // Every component must be known and complete; partial output/reasoning is
  // not a valid basis for a mismatch badge.
  if (components.some((component) => !component.coverage.complete)) return null;
  return allTokenTotal(components.map((component) => component.value));
}

/**
 * The cumulative snapshot belongs to the host-selected chat, not to an
 * arbitrary picker selection or a tree aggregate. Absence is normal on 2.7.3.
 */
export function crossCheckAllowed(
  hostTokens: HostTokens | null,
  hostSessionId: string | null,
  selectedSessionId: string | null,
  scope: string,
  summaryScope: string | undefined
): boolean {
  return !!hostTokens && !!hostSessionId && hostSessionId === selectedSessionId
    && scope === 'own' && summaryScope === 'own';
}

/** Cross-check only: never feeds session/tree totals or rollups. */
export function hostTokenMismatch(tokens: HostTokens | null, summary: SummaryDTO | null): boolean {
  if (!tokens || !summary) return false;
  // Host `prompt` already contains input + cacheRead + cacheWrite. Adding the
  // cache fields again would double count, so use prompt + output + reasoning
  // against the equivalent five-component message-derived sum. Never compare
  // against summary.totalTokens (the cumulative headline).
  const hostTotal = hostTokenTotal(tokens);
  const messageTotal = messageDerivedTotal(summary);
  if (hostTotal === null || messageTotal === null) return false; // incomplete coverage: suppress
  const tolerance = Math.max(1, Math.abs(messageTotal) * 0.01);
  return Math.abs(hostTotal - messageTotal) > tolerance;
}

export function isExactRelease(input: {
  config: { diagnostic: boolean; idleSeconds: number; liveSeconds: number; backfillReps: number; cooldownMs: number };
  raw: Record<string, any>;
}): boolean;

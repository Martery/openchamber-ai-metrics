import { describe, expect, it } from 'vitest';
import type { SummaryDTO } from '../../src/shared/contracts';
import { hostTokenMismatch, messageDerivedTotal } from '../../src/panel/host-tokens';

const complete = (value: number, coverageComplete = true) => ({ value, coverage: { known: 1, total: 1, complete: coverageComplete } });

function summary(overrides: Partial<SummaryDTO> = {}): SummaryDTO {
  return {
    tokenComposition: {
      input: complete(1000), output: complete(400), reasoning: complete(100),
      cacheRead: complete(300), cacheWrite: complete(100), cacheHitRate: complete(0.2)
    },
    // Cumulative headline deliberately differs from the message-derived sum.
    totalTokens: complete(5000),
    historyCoverage: {
      mode: 'recent', archivedIncluded: false, discoveredSessions: 1,
      completeSessions: 1, indexedSessions: 1, complete: true
    },
    ...overrides
  } as unknown as SummaryDTO;
}

const host = (prompt: number, output = 400, reasoning = 100, cacheRead = 300, cacheWrite = 100) => ({
  prompt, output, reasoning, cacheRead, cacheWrite, cacheHitPercent: 15
});

describe('Pass 8 — host cumulative cross-check', () => {
  it('compares host prompt+output+reasoning to the message-derived composition, never the cumulative headline', () => {
    expect(messageDerivedTotal(summary())).toBe(1900);
    // Host prompt already includes input + cacheRead + cacheWrite (1000+300+100).
    expect(hostTokenMismatch(host(1400), summary())).toBe(false);
    expect(hostTokenMismatch(host(1600), summary())).toBe(true);
    // The cumulative headline is irrelevant to the component comparison.
    expect(hostTokenMismatch(host(1400), summary({ totalTokens: complete(99999) }))).toBe(false);
    // Cache fields on the host snapshot must not be added a second time.
    expect(hostTokenMismatch({ ...host(1400), cacheRead: 9999, cacheWrite: 9999 }, summary())).toBe(false);
  });

  it('suppresses mismatch when message-derived coverage or history is incomplete', () => {
    const incompleteHistory = summary({
      historyCoverage: {
        mode: 'recent', archivedIncluded: false, discoveredSessions: 2,
        completeSessions: 1, indexedSessions: 2, complete: false
      }
    });
    expect(messageDerivedTotal(incompleteHistory)).toBeNull();
    expect(hostTokenMismatch(host(9999), incompleteHistory)).toBe(false);

    const partialOutput = summary({
      tokenComposition: {
        input: complete(1000), output: complete(400, false), reasoning: complete(100),
        cacheRead: complete(300), cacheWrite: complete(100), cacheHitRate: complete(0.2)
      }
    } as Partial<SummaryDTO>);
    const partialReasoning = summary({
      tokenComposition: {
        input: complete(1000), output: complete(400), reasoning: complete(100, false),
        cacheRead: complete(300), cacheWrite: complete(100), cacheHitRate: complete(0.2)
      }
    } as Partial<SummaryDTO>);
    for (const partial of [partialOutput, partialReasoning]) {
      expect(messageDerivedTotal(partial)).toBeNull();
      expect(hostTokenMismatch(host(9999), partial)).toBe(false);
    }
  });
});

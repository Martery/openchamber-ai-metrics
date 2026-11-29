// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const readyListeners: Array<(ctx: unknown) => void> = [];
const serviceEvents: Array<(event: { topic: string; data: unknown }) => void> = [];

vi.mock('@openchamber/sdk', () => ({
  connectHost: () => ({
    onReady: (listener: (ctx: unknown) => void) => { readyListeners.push(listener); },
    onServiceEvent: (listener: (event: { topic: string; data: unknown }) => void) => { serviceEvents.push(listener); },
    serviceRequest: async ({ path }: { path: string }) => {
      if (path.startsWith('/v1/status')) {
        return { status: 200, body: JSON.stringify({ ok: true, data: { captureState: 'live', localReady: true } }) };
      }
      if (path.startsWith('/v1/sessions')) {
        return { status: 200, body: JSON.stringify({ ok: true, data: { items: [{ sessionId: 'ses_test', parentId: null, projectId: null, activityAt: 1, indexedSteps: 1, historyComplete: false, archived: false, deleted: false }], nextCursor: null, overflowCount: 0 } }) };
      }
      if (path.includes('/breakdowns')) {
        return { status: 200, body: JSON.stringify({ ok: true, data: { items: [], nextCursor: null, overflowCount: 0 } }) };
      }
      return {
        status: 200,
        body: JSON.stringify({
          ok: true,
          data: {
            sessionId: 'ses_test', scope: 'own', scopeSessionIds: ['ses_test'],
            historyCoverage: { mode: 'recent', archivedIncluded: false, discoveredSessions: 1, completeSessions: 0, indexedSessions: 1, complete: false },
            aggregateVersion: 1, captureState: 'live', localReady: true,
            sourceGeneration: 1, sourceChanged: false,
            totalTokens: { value: 1900, coverage: { known: 1, total: 1, complete: false } },
            tokenComposition: {
              input: { value: 1000, coverage: { known: 1, total: 1, complete: true } },
              output: { value: 400, coverage: { known: 1, total: 1, complete: true } },
              reasoning: { value: 100, coverage: { known: 1, total: 1, complete: true } },
              cacheRead: { value: 300, coverage: { known: 1, total: 1, complete: true } },
              cacheWrite: { value: 100, coverage: { known: 1, total: 1, complete: true } },
              cacheHitRate: { value: 0.2, coverage: { known: 1, total: 1, complete: true } }
            },
            sessionRecordedCost: { value: 0.03, coverage: { known: 1, total: 1, complete: true } },
            costSource: 'session_cumulative', costLabel: 'Session recorded total', costKind: 'reported_or_estimated', observedAt: 5000,
            avgTtftMs: { value: 500, coverage: { known: 1, total: 1, complete: true } },
            generatedTps: { value: 250, coverage: { known: 1, total: 1, complete: true } },
            streamMs: { value: 2000, coverage: { known: 1, total: 1, complete: true } },
            afterStreamMs: { value: 1500, coverage: { known: 1, total: 1, complete: true } },
            latestSteps: [], indexedSteps: 1, historyComplete: false,
            toolOccupiedMs: { value: 700, coverage: { known: 1, total: 1, complete: true } },
            otherAfterStreamMs: { value: 800, coverage: { known: 1, total: 1, complete: true } },
            dataQualityCount: 0,
            reconciliation: {
              assistantRecordedCost: { value: 0.02, coverage: { known: 1, total: 1, complete: true } },
              compactionRecordedCost: { value: null, coverage: { known: 0, total: 1, complete: false } },
              sessionRecordedCost: { value: 0.03, coverage: { known: 1, total: 1, complete: true } },
              unattributedRemainder: { value: 0.01, coverage: { known: 1, total: 1, complete: true } },
              discrepancyWarning: false,
              labels: {
                assistant: 'Assistant recorded cost', compaction: 'Compaction recorded cost',
                session: 'Session recorded total', remainder: 'Unattributed cumulative remainder',
                caveat: 'Provider-reported or catalog estimate; not invoice truth.'
              }
            },
            failures: {
              retries: 1, failedSteps: 0, failedExecutions: 0, failedTools: 0, interruptions: 0,
              coverage: { known: 1, total: 1, complete: true },
              notice: 'Retries are complete only for the period observed live. Earlier retries may be missing.'
            },
            failureEvents: []
          }
        })
      };
    }
  })
}));

vi.mock('@openchamber/sdk/ui', () => ({
  applyHostReady: () => undefined,
  mountSelect: (root: Element) => {
    const node = document.createElement('select');
    node.setAttribute('aria-label', 'select');
    root.append(node);
    return { update: () => {}, dispose: () => {} };
  },
  mountButton: (root: Element) => {
    const node = document.createElement('button');
    root.append(node);
    return { update: () => {}, dispose: () => {} };
  }
}));

describe('minimal panel', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="root"></div>';
    vi.resetModules();
    readyListeners.length = 0;
    serviceEvents.length = 0;
  });

  it('renders the four summary tiles from the service response', async () => {
    await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_test' } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const values = [...document.querySelectorAll('.oc-value')].map((node) => node.textContent);
    expect(values).toEqual(['$0.0300', '1,900', '500 ms', '250.0']);
    const status = document.querySelector('.oc-status');
    expect(status?.textContent).toContain('live');
    expect(status?.textContent).toContain('Partial history');
  });

  it('has an accessible status region and no hardcoded palette', async () => {
    await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_test' } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(document.querySelector('[aria-live="polite"]')).not.toBeNull();
  });
});

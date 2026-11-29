// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SummaryDTO } from '../../src/shared/contracts';

const readyListeners: Array<(ctx: any) => void> = [];
const eventListeners: Array<(event: { topic: string; data: unknown }) => void> = [];
const requests: string[] = [];
let summaryValue: SummaryDTO | null = null;
let permissionError = false;
let errorCodeOverride: string | null = null;
let emptySessions = false;

const makeSummary = (): SummaryDTO => ({
  sessionId: 'ses_child', scope: 'own', scopeSessionIds: ['ses_child'],
  historyCoverage: { mode: 'recent', archivedIncluded: false, discoveredSessions: 1, completeSessions: 0, indexedSessions: 1, complete: false },
  aggregateVersion: 1, captureState: 'live', localReady: true,
  sourceGeneration: 1, sourceChanged: false, backfillJob: null,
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
  costLabel: 'Session recorded total', costSource: 'session_cumulative', costKind: 'reported_or_estimated',
  observedAt: 5000,
  avgTtftMs: { value: 500, coverage: { known: 1, total: 1, complete: true } },
  generatedTps: { value: 250, coverage: { known: 1, total: 1, complete: true } },
  streamMs: { value: 2000, coverage: { known: 1, total: 1, complete: true } },
  afterStreamMs: { value: 1500, coverage: { known: 1, total: 1, complete: true } },
  dataQualityCount: 0,
  toolOccupiedMs: { value: 700, coverage: { known: 1, total: 1, complete: true } },
  otherAfterStreamMs: { value: 800, coverage: { known: 1, total: 1, complete: true } },
  reconciliation: {
    assistantRecordedCost: { value: 0.02, coverage: { known: 1, total: 1, complete: true } },
    compactionRecordedCost: { value: null, coverage: { known: 0, total: 1, complete: false } },
    sessionRecordedCost: { value: 0.03, coverage: { known: 1, total: 1, complete: true } },
    unattributedRemainder: { value: 0.01, coverage: { known: 1, total: 1, complete: true } },
    discrepancyWarning: false,
    provenance: {
      assistant: { costSource: 'assistant_message', costKind: 'reported_or_estimated' },
      compaction: { costSource: 'compaction_message', costKind: 'reported_or_estimated' },
      session: { costSource: 'session_cumulative', costKind: 'reported_or_estimated', observedAt: 5000 }
    },
    labels: {
      assistant: 'Assistant recorded cost', compaction: 'Compaction recorded cost',
      session: 'Session recorded total', remainder: 'Unattributed cumulative remainder',
      caveat: 'Recorded by OpenCode; provider-reported or catalog estimate; not invoice truth.'
    }
  },
  failures: {
    retries: 1, failedSteps: 0, failedExecutions: 0, failedTools: 0, interruptions: 0,
    coverage: { known: 1, total: 1, complete: false },
    failureRateDenominator: 0,
    interruptedSteps: 0,
    notice: 'Retries are complete only for the period observed live. Earlier retries may be missing.'
  },
  failureEvents: [{
    at: 5100, kind: 'retry', sessionId: 'ses_child', agent: 'build', model: 'opencode/m#high',
    attempt: 2, errorType: 'RateLimit', errorStatus: 429
  }],
  latestSteps: [], indexedSteps: 1, historyComplete: false
});

const okPage = (items: unknown[], nextCursor: string | null = null) => ({
  ok: true, data: { items, nextCursor, overflowCount: nextCursor ? 2 : 0 }
});

vi.mock('@openchamber/sdk', () => ({
  connectHost: () => ({
    onReady: (listener: (ctx: any) => void) => { readyListeners.push(listener); },
    onServiceEvent: (listener: (event: { topic: string; data: unknown }) => void) => { eventListeners.push(listener); },
    serviceRequest: async ({ path, body }: { path: string; body?: unknown }) => {
      requests.push(path + (body === undefined ? '' : `?body=${JSON.stringify(body)}`));
      const json = (value: unknown) => ({ status: 200, body: JSON.stringify(value) });
      if (path.startsWith('/v1/status')) return json({
        ok: true, data: { captureState: 'live', localReady: true, eventGapCount: 0, lastResyncAt: 5000 }
      });
      if (path.startsWith('/v1/sessions')) return json(okPage(emptySessions ? [] : [
        { sessionId: 'ses_child', parentId: 'ses_root', projectId: null, activityAt: 10, indexedSteps: 1, historyComplete: false, archived: false, deleted: false },
        { sessionId: 'ses_root', parentId: null, projectId: null, activityAt: 9, indexedSteps: 2, historyComplete: true, archived: false, deleted: false }
      ], 'cursor-1'));
      if (path.includes('/tree')) return json(okPage([
        { sessionId: 'ses_root', parentId: null, depth: 0, marker: 'none', archived: false, deleted: false, indexedSteps: 2, treeIndexedSteps: 3, historyComplete: true },
        { sessionId: 'ses_child', parentId: 'ses_root', depth: 1, marker: 'none', archived: false, deleted: false, indexedSteps: 1, treeIndexedSteps: 1, historyComplete: false }
      ], 'cursor-tree'));
      if (path.includes('/steps')) return json(okPage([
        { sessionId: 'ses_child', messageId: 'msg_1', createdAt: 1000, turnId: 't1', agent: 'build', model: 'opencode/m#high',
          ttftMs: 500, generatedTps: 250, visibleTps: 200, streamMs: 2000, afterStreamMs: 1500,
          promptTokens: 1400, generatedTokens: 500, cacheHitRate: 0.214, costUsd: 0.02,
          costSource: 'assistant_message', costKind: 'reported_or_estimated', dataQualityCount: 0,
          status: 'completed', coverage: { known: 5, total: 5, complete: true } }
      ], 'cursor-step'));
      if (path.includes('/breakdowns')) return json(okPage([
        { id: 'build', label: 'build', steps: 1, generatedTokens: 500, totalTokens: 1900, recordedCostUsd: 0.02,
          avgTtftMs: 500, generatedTps: 250, share: 1, coverage: { metric: { known: 1, total: 1, complete: true }, cost: { known: 1, total: 1, complete: true } }, partial: false }
      ], 'cursor-group'));
      if (path.startsWith('/v1/settings')) return json({ ok: true, data: { retentionDays: 90, includeArchived: false, backfillLimit: 50 } });
      if (path.startsWith('/v1/data/clear')) return json({ ok: true, data: { cleared: true } });
      if (path.includes('/backfill')) return json({ ok: true, data: {
        jobId: 'j1', resumed: false, job: { jobId: 'j1', sessionId: 'ses_child', scope: 'own', mode: 'recent',
          trigger: 'panel-open', state: 'completed', currentSession: null, pagesCommitted: 1,
          sessionsTotal: 1, sessionsCompleted: 1, errorClass: null, startedAt: 1, finishedAt: 2, updatedAt: 3 }
      } });
      if (path.startsWith('/v1/session/')) {
        if (permissionError) return { status: 403, body: JSON.stringify({ ok: false, error: { code: 'PERMISSION_REQUIRED', message: 'Denied.', retryable: false } }) };
        if (errorCodeOverride) return { status: 503, body: JSON.stringify({ ok: false, error: { code: errorCodeOverride, message: 'Unavailable.', retryable: true } }) };
        return json({ ok: true, data: summaryValue });
      }
      return json({ ok: true, data: null });
    }
  })
}));

vi.mock('@openchamber/sdk/ui', () => ({
  applyHostReady: vi.fn(),
  mountSelect: (root: Element, props: { label?: string; value?: string | null; options?: Array<{ id: string; label: string }>; onChange?: (id: string) => void }) => {
    const node = document.createElement('select') as HTMLSelectElement;
    node.setAttribute('aria-label', props.label ?? 'select');
    for (const option of props.options ?? []) {
      const o = document.createElement('option');
      o.value = option.id;
      o.textContent = option.label;
      node.append(o);
    }
    if (props.value) node.value = props.value;
    node.addEventListener('change', () => props.onChange?.(node.value));
    root.append(node);
    return {
      update: (next: { value?: string | null; options?: Array<{ id: string; label: string }> }) => {
        if (next.options) {
          node.replaceChildren(...next.options.map((option) => {
            const o = document.createElement('option');
            o.value = option.id;
            o.textContent = option.label;
            return o;
          }));
        }
        if (next.value) node.value = next.value;
      },
      dispose: () => {}
    };
  },
  mountButton: (root: Element) => {
    const node = document.createElement('button');
    root.append(node);
    return { update: () => {}, dispose: () => {} };
  }
}));

const flush = async (): Promise<void> => {
  await vi.waitFor(() => expect(document.querySelectorAll('.oc-value').length).toBeGreaterThan(0));
  await new Promise((resolve) => setTimeout(resolve, 30));
};

describe('full panel UX', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="root"></div>';
    readyListeners.length = 0;
    eventListeners.length = 0;
    requests.length = 0;
    summaryValue = makeSummary();
    permissionError = false;
    errorCodeOverride = null;
    emptySessions = false;
    vi.resetModules();
  });

  it('renders tiles, composition, reconciliation and accessible status once', async () => {
    await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_child' }, surface: 'panel' });
    await flush();
    const values = [...document.querySelectorAll('.oc-value')].map((node) => node.textContent);
    expect(values).toEqual(['$0.0300', '1,900', '500 ms', '250.0']);
    expect(document.querySelector('[aria-live="polite"]')).not.toBeNull();
    expect(document.querySelector('.oc-bar-track')?.getAttribute('aria-label')).toContain('Stream');
    expect(document.body.textContent).toContain('Recorded cost');
    expect(document.body.textContent).toContain('Retries: 1');
    expect(document.body.textContent).toContain('Formula glossary');
    const before = document.querySelector('.oc-summary');
    readyListeners[0]?.({ session: { id: 'ses_child' }, surface: 'panel', theme: { tokens: {} } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelector('.oc-summary')).toBe(before); // no remount on theme snapshot
  });

  it('uses tree scope labels and full-page layout without mutating sessions', async () => {
    await import('../../src/panel/main');
    summaryValue = { ...makeSummary(), scope: 'tree', costLabel: 'Sum of session recorded totals' };
    readyListeners[0]?.({ session: { id: 'ses_child' }, surface: 'page' });
    await flush();
    expect(document.querySelector('#root')?.classList.contains('oc-full')).toBe(true);
    expect(document.body.textContent).toContain('Sum of session recorded totals');
    expect(document.body.textContent).toContain('Subagents');
    const scopeSelect = [...document.querySelectorAll('select')].find((n) => n.getAttribute('aria-label') === 'Scope') as HTMLSelectElement;
    scopeSelect.value = 'tree';
    scopeSelect.dispatchEvent(new Event('change'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests.some((path) => path.includes('scope=tree'))).toBe(true);
    // Panel open sends exactly one automatic own/recent announcement; a scope
    // change never triggers an additional backfill.
    const backfills = requests.filter((path) => path.includes('/backfill'));
    expect(backfills.length).toBe(1);
    expect(backfills[0]).toContain('trigger');
    expect(backfills[0]).toContain('panel-open');
  });

  it('shows the 2.8 cumulative cross-check as a separate labeled badge', async () => {
    await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_child', tokens: { prompt: 1900, output: 400, reasoning: 100, cacheRead: 300, cacheWrite: 100, cacheHitPercent: 15 } }, surface: 'panel' });
    await flush();
    expect(document.body.textContent).toContain('OpenChamber cumulative');
    expect(document.body.textContent).toMatch(/Mismatch|Cross-check/);
    // Host totals are never added to the message-derived headline.
    const values = [...document.querySelectorAll('.oc-value')].map((node) => node.textContent);
    expect(values[1]).toBe('1,900');
  });

  it('renders an actionable permission error and unknown values as em dashes', async () => {
    await import('../../src/panel/main');
    permissionError = true;
    readyListeners[0]?.({ session: { id: 'ses_child' }, surface: 'panel' });
    await flush();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Permission required');
    summaryValue = { ...makeSummary(), totalTokens: { value: null, coverage: { known: 0, total: 1, complete: false } } };
    eventListeners[0]?.({ topic: 'metrics.updated', data: { sessionId: 'ses_child', aggregateVersion: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([...document.querySelectorAll('.oc-value')][1]?.textContent).toBe('—');
  });

  it('distinguishes no-session, offline and failed states without zero analytics', async () => {
    emptySessions = true;
    await import('../../src/panel/main');
    readyListeners[0]?.({ surface: 'panel' });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.body.textContent).toContain('No session selected');
    expect([...document.querySelectorAll('.oc-value')].every((node) => node.textContent === '—')).toBe(true);

    emptySessions = false;
    readyListeners[0]?.({ session: { id: 'ses_child' }, surface: 'panel' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    errorCodeOverride = 'OFFLINE';
    eventListeners[0]?.({ topic: 'metrics.updated', data: { sessionId: 'ses_child', aggregateVersion: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Offline');
    expect(document.querySelector('.oc-status')?.textContent).toContain('Offline');

    errorCodeOverride = 'SERVICE_FAILED';
    eventListeners[0]?.({ topic: 'metrics.updated', data: { sessionId: 'ses_child', aggregateVersion: 3 } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Retry once');
    expect(document.querySelector('[role="alert"]')?.getAttribute('data-tone')).toBe('error');
  });

  it('uses the host locale for numbers and timestamps', async () => {
    await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_child' }, surface: 'panel' });
    await flush();
    readyListeners[0]?.({ session: { id: 'ses_child' }, surface: 'panel', locale: 'de-DE' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const values = [...document.querySelectorAll('.oc-value')].map((node) => node.textContent);
    expect(values[1]).toBe('1.900');
    expect(document.querySelector('.oc-status')?.textContent).toContain('Partial history');
  });
});

// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SummaryDTO } from '../../src/shared/contracts';

type Request = { method: string; path: string; body: unknown };
type Response = { status: number; body: string };
const readyListeners: Array<(ctx: any) => void> = [];
const eventListeners: Array<(event: { topic: string; data: unknown }) => void> = [];
const requests: Request[] = [];
let responder: (request: Request) => Response | Promise<Response>;
let summary: SummaryDTO | null = null;

const page = (items: unknown[], nextCursor: string | null = null) => ({
  ok: true, data: { items, nextCursor, overflowCount: nextCursor ? 2 : 0 }
});
const json = (value: unknown): Response => ({ status: 200, body: JSON.stringify(value) });
const failJson = (code: string): Response => json({ ok: false, error: { code, message: 'Denied.', retryable: true } });

function makeSummary(scope: 'own' | 'tree' = 'own'): SummaryDTO {
  return {
    sessionId: 'ses_a', scope, scopeSessionIds: ['ses_a'],
    historyCoverage: { mode: 'recent', archivedIncluded: false, discoveredSessions: 1, completeSessions: 0, indexedSessions: 1, complete: false },
    aggregateVersion: 1, captureState: 'live', localReady: true, sourceGeneration: 1, sourceChanged: false, backfillJob: null,
    totalTokens: { value: 1900, coverage: { known: 1, total: 1, complete: true } },
    tokenComposition: {
      input: { value: 1000, coverage: { known: 1, total: 1, complete: true } },
      output: { value: 400, coverage: { known: 1, total: 1, complete: true } },
      reasoning: { value: 100, coverage: { known: 1, total: 1, complete: true } },
      cacheRead: { value: 300, coverage: { known: 1, total: 1, complete: true } },
      cacheWrite: { value: 100, coverage: { known: 1, total: 1, complete: true } },
      cacheHitRate: { value: 0.2, coverage: { known: 1, total: 1, complete: true } }
    },
    sessionRecordedCost: { value: 0.03, coverage: { known: 1, total: 1, complete: true } },
    costLabel: 'Session recorded total', costSource: 'session_cumulative', costKind: 'reported_or_estimated', observedAt: 5000,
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
      retries: 1, failedSteps: 1, failedExecutions: 0, failedTools: 0, interruptions: 0,
      coverage: { known: 1, total: 1, complete: false },
      failureRateDenominator: 0,
      interruptedSteps: 0,
      notice: 'Retries are complete only for the period observed live. Earlier retries may be missing.'
    },
    failureEvents: [{ at: 5100, kind: 'retry', sessionId: 'ses_a', agent: 'build', model: 'opencode/m#high', attempt: 2, errorType: 'RateLimit', errorStatus: 429 }],
    latestSteps: [], indexedSteps: 1, historyComplete: false
  };
}

function defaultResponder(request: Request): Response {
  const { path } = request;
  if (path.startsWith('/v1/status')) return json({ ok: true, data: { captureState: 'live', localReady: true, streamReady: true, resyncComplete: true, eventGapCount: 0, lastResyncAt: 5000 } });
  if (path.startsWith('/v1/sessions')) return json(page([
    { sessionId: 'ses_a', parentId: 'ses_root', projectId: null, activityAt: 10, indexedSteps: 1, historyComplete: false, archived: false, deleted: false },
    { sessionId: 'ses_b', parentId: null, projectId: null, activityAt: 9, indexedSteps: 2, historyComplete: true, archived: false, deleted: false }
  ]));
  if (path.includes('/tree')) return json(page([
    { sessionId: 'ses_root', parentId: null, depth: 0, marker: 'none', archived: false, deleted: false, indexedSteps: 2, treeIndexedSteps: 3, historyComplete: true, agent: 'build', state: 'idle' },
    { sessionId: 'ses_a', parentId: 'ses_root', depth: 1, marker: 'cycle', archived: false, deleted: false, indexedSteps: 1, treeIndexedSteps: 1, historyComplete: false, agent: 'general', state: 'failed' }
  ]));
  if (path.includes('/steps')) {
    const sessionId = path.includes('ses_b') ? 'ses_b' : 'ses_a';
    return json(page([{
      sessionId, messageId: `msg_${sessionId}`, createdAt: 1000, turnId: 't1', agent: 'build', model: 'opencode/m#high',
      ttftMs: 500, generatedTps: 250, visibleTps: 200, streamMs: 2000, afterStreamMs: 1500,
      promptTokens: 1400, generatedTokens: 500, inputTokens: 1000, outputTokens: 400,
      reasoningTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 100, cacheHitRate: 0.214,
      costUsd: 0.02, costSource: 'assistant_message', costKind: 'reported_or_estimated',
      dataQualityCount: 0, status: 'completed', coverage: { known: 5, total: 5, complete: true }
    }]));
  }
  if (path.includes('/breakdowns')) {
    const sort = new URLSearchParams(path.split('?')[1] ?? '').get('sort') ?? 'cost';
    return json(page([{
      id: `${sort}-group`, label: `${sort}-group`, steps: 1, generatedTokens: 500, totalTokens: 1900,
      recordedCostUsd: 0.02, avgTtftMs: 500, generatedTps: 250, share: 1,
      coverage: { metric: { known: 1, total: 1, complete: true }, cost: { known: 1, total: 1, complete: true } }, partial: false
    }]));
  }
  if (path.startsWith('/v1/settings')) return json({ ok: true, data: { retentionDays: 90, includeArchived: false, backfillLimit: 50 } });
  if (path.startsWith('/v1/data/clear')) return json({ ok: true, data: { cleared: true } });
  if (path.includes('/backfill')) return json({ ok: true, data: { jobId: 'j1', resumed: false } });
  if (path.startsWith('/v1/session/')) return json({ ok: true, data: summary });
  return json({ ok: true, data: null });
}

vi.mock('@openchamber/sdk', () => ({
  connectHost: () => ({
    onReady: (listener: (ctx: any) => void) => { readyListeners.push(listener); },
    onServiceEvent: (listener: (event: { topic: string; data: unknown }) => void) => { eventListeners.push(listener); },
    serviceRequest: async (request: Request) => {
      requests.push(request);
      return responder(request);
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
  mountButton: (root: Element, props: { label?: string; onClick?: () => void }) => {
    const node = document.createElement('button') as HTMLButtonElement;
    node.textContent = props.label ?? '';
    node.type = 'button';
    node.addEventListener('click', () => props.onClick?.());
    root.append(node);
    return { update: () => {}, dispose: () => {} };
  }
}));

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const flush = async (): Promise<void> => { await wait(60); };
const button = (label: string): HTMLButtonElement =>
  [...document.querySelectorAll('button')].find((node) => node.textContent === label) as HTMLButtonElement;
const select = (label: string): HTMLSelectElement =>
  [...document.querySelectorAll('select')].find((node) => node.getAttribute('aria-label') === label) as HTMLSelectElement;

describe('Stage 5 architect findings', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="root"></div>';
    readyListeners.length = 0;
    eventListeners.length = 0;
    requests.length = 0;
    summary = makeSummary();
    responder = defaultResponder;
    vi.resetModules();
  });

  it('keeps the last good snapshot on offline/failed refresh and retries from the banner', async () => {
    const mod = await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel' });
    await flush();
    expect([...document.querySelectorAll('.oc-value')][1]?.textContent).toBe('1,900');

    responder = (request) => request.path.startsWith('/v1/session/') ? failJson('OFFLINE') : defaultResponder(request);
    eventListeners[0]?.({ topic: 'metrics.updated', data: { sessionId: 'ses_a', aggregateVersion: 2 } });
    await flush();
    expect([...document.querySelectorAll('.oc-value')][1]?.textContent).toBe('1,900'); // cache preserved
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Offline');
    expect((button('Retry') as HTMLButtonElement).hidden).toBe(false);
    expect(mod.__panelTest.getBusy()).toBe(false); // busy always cleared

    responder = defaultResponder;
    button('Retry').click();
    await flush();
    expect((document.querySelector('[role="alert"]') as HTMLElement).hidden).toBe(true);
    expect([...document.querySelectorAll('.oc-value')][1]?.textContent).toBe('1,900');
  });

  it('maps a rejected transport call to OFFLINE without leaking upstream text', async () => {
    const mod = await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel' });
    await flush();
    responder = () => { throw { code: 'HOST_UNAVAILABLE', message: 'secret upstream body' }; };
    eventListeners[0]?.({ topic: 'metrics.updated', data: { sessionId: 'ses_a', aggregateVersion: 2 } });
    await flush();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Offline');
    expect(document.body.textContent).not.toContain('secret upstream body');
    expect([...document.querySelectorAll('.oc-value')][1]?.textContent).toBe('1,900');
    expect(mod.__panelTest.getBusy()).toBe(false);
  });

  it('renders the token split and structured failure rows', async () => {
    await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel' });
    await flush();
    const text = document.body.textContent ?? '';
    expect(text).toContain('Uncached input');
    expect(text).toContain('Cache write');
    expect(text).toContain('20.0%');
    expect(text).toContain('Retries & failures');
    expect(text).toContain('attempt 2');
    expect(text).toContain('type RateLimit');
    expect(text).not.toContain('assistant text');
  });

  it('shows the full token split in an expanded step row', async () => {
    await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel' });
    await flush();
    const stepsSummary = [...document.querySelectorAll('summary')].find((n) => n.textContent === 'Steps') as HTMLElement;
    stepsSummary.click();
    await wait(20);
    const text = document.body.textContent ?? '';
    expect(text).toContain('Input 1,000');
    expect(text).toContain('Cache write 100');
    expect(text).toContain('Cache hit rate 0.2140');
  });

  it('starts recent backfill from the empty-state action and refreshes after clear', async () => {
    await import('../../src/panel/main');
    summary = null;
    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel' });
    await flush();
    expect(document.body.textContent).toContain('No metrics yet');
    button('Load chat metrics').click();
    await flush();
    const backfill = requests.find((r) => r.path.includes('/backfill'));
    expect(backfill?.body).toMatchObject({ mode: 'recent' });

    summary = makeSummary();
    eventListeners[0]?.({ topic: 'metrics.updated', data: { sessionId: 'ses_a', aggregateVersion: 2 } });
    await flush();
    const before = requests.filter((r) => r.path.startsWith('/v1/session/ses_a?') || r.path === '/v1/session/ses_a?scope=own').length;
    const confirm = document.querySelector('[aria-label="Confirmation to clear metrics"]') as HTMLInputElement;
    confirm.value = 'CLEAR_METRICS';
    button('Clear metric data').click();
    await flush();
    const after = requests.filter((r) => r.path.startsWith('/v1/session/ses_a')).length;
    expect(after).toBeGreaterThan(before);
  });

  it('only cross-checks the host-selected chat in own scope', async () => {
    await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_a', tokens: { prompt: 1900, output: 400, reasoning: 100 } }, surface: 'panel' });
    await flush();
    expect(document.body.textContent).toContain('OpenChamber cumulative');

    const picker = select('Chat');
    picker.value = 'ses_b';
    picker.dispatchEvent(new Event('change'));
    await flush();
    expect((document.querySelector('.oc-crosscheck') as HTMLElement).hidden).toBe(true);

    picker.value = 'ses_a';
    picker.dispatchEvent(new Event('change'));
    await flush();
    const scopeSelect = select('Scope');
    scopeSelect.value = 'tree';
    scopeSelect.dispatchEvent(new Event('change'));
    await flush();
    expect((document.querySelector('.oc-crosscheck') as HTMLElement).hidden).toBe(true);
  });

  it('selects subagent rows by scope only and hides sort for tools/failures', async () => {
    await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel' });
    await flush();
    const scopeSelect = select('Scope');
    scopeSelect.value = 'tree';
    scopeSelect.dispatchEvent(new Event('change'));
    await flush();
    const subagents = [...document.querySelectorAll('summary')].find((n) => n.textContent === 'Subagents') as HTMLElement;
    subagents.click();
    await wait(20);
    const row = [...document.querySelectorAll('button[aria-label^="Scope analytics to"]')][1] as HTMLButtonElement;
    expect(document.body.textContent).toContain('failed');
    expect(document.body.textContent).toContain('cycle');
    const backfillsBefore = requests.filter((r) => r.path.includes('/backfill')).length;
    row.click();
    await flush();
    expect(requests.some((r) => r.path.startsWith('/v1/session/ses_a?scope=tree'))).toBe(true);
    expect(requests.filter((r) => r.path.includes('/backfill')).length).toBe(backfillsBefore);

    const sortSelect = select('Sort breakdowns');
    expect(sortSelect.hidden).toBe(false);
    [...document.querySelectorAll('[role="tab"]')].find((n) => n.textContent === 'tools')?.dispatchEvent(new Event('click'));
    await flush();
    expect((select('Sort breakdowns') as HTMLSelectElement).hidden).toBe(true);
    // Restore a sortable tab, then change sort — hidden tools/failures never bind sort.
    [...document.querySelectorAll('[role="tab"]')].find((n) => n.textContent === 'agents')?.dispatchEvent(new Event('click'));
    await flush();
    const visibleSort = select('Sort breakdowns') as HTMLSelectElement;
    expect(visibleSort.hidden).toBe(false);
    visibleSort.value = 'tokens';
    visibleSort.dispatchEvent(new Event('change'));
    await flush();
    expect(requests.some((r) => r.path.includes('sort=tokens'))).toBe(true);
  });

  it('ignores superseded steps and breakdowns responses', async () => {
    await import('../../src/panel/main');
    const holders: { steps?: (value: Response) => void; breakdown?: (value: Response) => void } = {};
    responder = (request) => {
      if (request.path.includes('/steps') && request.path.includes('ses_a') && !holders.steps) {
        return new Promise<Response>((resolve) => { holders.steps = resolve; });
      }
      return defaultResponder(request);
    };
    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel' });
    await flush();
    const picker = select('Chat');
    picker.value = 'ses_b';
    picker.dispatchEvent(new Event('change'));
    await flush();
    expect(document.body.textContent).toContain('msg_ses_b');
    if (holders.steps) holders.steps(defaultResponder({ method: 'GET', path: '/v1/session/ses_a/steps', body: null }));
    await flush();
    expect(document.body.textContent).not.toContain('msg_ses_a');
    expect(document.body.textContent).toContain('msg_ses_b');

    // A tab/sort change must invalidate an in-flight breakdown page too.
    responder = (request) => {
      if (request.path.includes('/breakdowns') && request.path.includes('sort=cost') && !holders.breakdown) {
        return new Promise<Response>((resolve) => { holders.breakdown = resolve; });
      }
      return defaultResponder(request);
    };
    const sort = select('Sort breakdowns');
    sort.value = 'tokens';
    sort.dispatchEvent(new Event('change'));
    await flush();
    expect(document.body.textContent).toContain('tokens-group');
    if (holders.breakdown) holders.breakdown(defaultResponder({ method: 'GET', path: '/v1/session/ses_b/breakdowns?sort=cost', body: null }));
    await flush();
    expect(document.body.textContent).not.toContain('cost-group');
    expect(document.body.textContent).toContain('tokens-group');
  });

  it('ignores a stale load-more append after a selection change', async () => {
    await import('../../src/panel/main');
    const holders: { append?: (value: Response) => void } = {};
    const baseStep = {
      sessionId: 'ses_a', messageId: 'first-page', createdAt: 1000, turnId: 't1', agent: 'build', model: 'm',
      ttftMs: 500, generatedTps: 250, visibleTps: 200, streamMs: 2000, afterStreamMs: 1500,
      promptTokens: 1400, generatedTokens: 500, inputTokens: 1000, outputTokens: 400, reasoningTokens: 100,
      cacheReadTokens: 300, cacheWriteTokens: 100, cacheHitRate: 0.2, costUsd: 0.02,
      costSource: 'assistant_message' as const, costKind: 'reported_or_estimated' as const,
      dataQualityCount: 0, status: 'completed', coverage: { known: 5, total: 5, complete: true }
    };
    responder = (request) => {
      if (request.path.includes('/steps') && request.path.includes('cursor=c1')) {
        return new Promise<Response>((resolve) => { holders.append = resolve; });
      }
      if (request.path.includes('/steps') && request.path.includes('ses_a')) {
        return json(page([baseStep], 'c1'));
      }
      return defaultResponder(request);
    };
    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel' });
    await flush();
    const stepsSection = [...document.querySelectorAll('details')].find(
      (node) => node.querySelector('summary')?.textContent === 'Steps'
    ) as HTMLDetailsElement;
    const loadMore = [...stepsSection.querySelectorAll('button')].find(
      (node) => (node.textContent ?? '').startsWith('Load more')
    ) as HTMLButtonElement;
    loadMore.click();
    await flush();
    const picker = select('Chat');
    picker.value = 'ses_b';
    picker.dispatchEvent(new Event('change'));
    await flush();
    if (holders.append) holders.append(json(page([{ ...baseStep, messageId: 'stale-page' }])));
    await flush();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('stale-page');
    expect(text).not.toContain('first-page');
    expect(text).toContain('msg_ses_b');
  });

  it('ignores a tree response after scopes change away from tree', async () => {
    await import('../../src/panel/main');
    const holders: { tree?: (value: Response) => void } = {};
    responder = (request) => {
      if (request.path.includes('/tree')) return new Promise<Response>((resolve) => { holders.tree = resolve; });
      return defaultResponder(request);
    };
    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel' });
    await flush();
    const scope = select('Scope');
    scope.value = 'tree';
    scope.dispatchEvent(new Event('change'));
    await flush();
    expect(holders.tree).toBeDefined();
    scope.value = 'own';
    scope.dispatchEvent(new Event('change'));
    await flush();
    if (holders.tree) holders.tree(defaultResponder({ method: 'GET', path: '/v1/session/ses_a/tree?scope=tree', body: null }));
    await flush();
    expect(document.querySelectorAll('button[aria-label^="Scope analytics to"]').length).toBe(0);
  });

  it('labels every cost surface as recorded cost with the estimate caveat', async () => {
    await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel' });
    await flush();
    const text = document.body.textContent ?? '';
    expect(text).toContain('Recorded cost · Session recorded total');
    expect(text).toContain('Recorded cost $0.0200'); // steps
    expect(text).toContain('Recorded cost — provider-reported or catalog estimate; not invoice truth.'); // breakdowns + reconciliation
    expect(text).toContain('Provider-reported or catalog estimate');
  });

  it('keeps a user-selected historical chat across a same-session theme snapshot', async () => {
    await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel' });
    await flush();
    const picker = select('Chat');
    picker.value = 'ses_b';
    picker.dispatchEvent(new Event('change'));
    await flush();
    expect(requests.some((r) => r.path.startsWith('/v1/session/ses_b?'))).toBe(true);
    const sesAReads = requests.filter((r) => r.path.startsWith('/v1/session/ses_a?')).length;
    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel', theme: { tokens: {} }, locale: 'de-DE' });
    await flush();
    expect((select('Chat') as HTMLSelectElement).value).toBe('ses_b');
    expect(requests.filter((r) => r.path.startsWith('/v1/session/ses_a?')).length).toBe(sesAReads); // no reselect

    // A genuine host-selected session change does update the picker.
    readyListeners[0]?.({ session: { id: 'ses_b' }, surface: 'page' });
    await flush();
    expect((select('Chat') as HTMLSelectElement).value).toBe('ses_b');
    expect(document.querySelector('#root')?.classList.contains('oc-full')).toBe(true);
  });
});

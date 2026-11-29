import type { FailureSummary, GroupBreakdown, Page, Scope, ToolBreakdown } from '../shared/contracts';
import { fmtInt, fmtMs, fmtRate, fmtUsd } from './components';
import { bar, collapsible, el, stateBlock, unknown } from './ui';
import { serviceGet } from './host';

type Kind = 'agents' | 'models' | 'tools' | 'failures';
type Sort = 'cost' | 'tokens' | 'steps' | 'latency';

export type BreakdownsView = { refresh: (sessionId: string | null, scope: Scope) => Promise<void> };

export function mountBreakdowns(container: HTMLElement): BreakdownsView {
  const section = collapsible('Agents / models / tools / failures', false);
  container.append(section.root);
  const tabs = el('div', 'oc-tabs');
  tabs.setAttribute('role', 'tablist');
  const body = el('div', 'oc-breakdown-body');
  section.body.append(
    el('p', 'oc-notice', 'Recorded cost — provider-reported or catalog estimate; not invoice truth.'),
    tabs, body
  );

  let active: Kind = 'agents';
  let sort: Sort = 'cost';
  let current: { sessionId: string; scope: Scope } | null = null;
  let cursor: string | null = null;
  let generation = 0;

  const buttons: HTMLButtonElement[] = [];
  for (const kind of ['agents', 'models', 'tools', 'failures'] as Kind[]) {
    const button = el('button', 'oc-tab', kind);
    button.type = 'button';
    button.setAttribute('role', 'tab');
    button.addEventListener('click', () => {
      if (active === kind) return;
      active = kind;
      // Tools/failures have no server-side sort: hide the control and reset it.
      sortSelect.hidden = !sortable();
      void load(false, ++generation);
    });
    tabs.append(button);
    buttons.push(button);
  }
  const sortSelect = el('select', 'oc-input');
  sortSelect.setAttribute('aria-label', 'Sort breakdowns');
  for (const option of ['cost', 'tokens', 'steps', 'latency'] as Sort[]) {
    const node = el('option', '', option);
    node.value = option;
    sortSelect.append(node);
  }
  sortSelect.addEventListener('change', () => {
    sort = sortSelect.value as Sort;
    void load(false, ++generation);
  });
  section.body.append(sortSelect);

  const loadMore = el('button', 'oc-button', 'Load more');
  loadMore.type = 'button';
  loadMore.addEventListener('click', () => { void load(true, generation); });
  section.body.append(loadMore);

  const sortable = (): boolean => active === 'agents' || active === 'models';

  function groupRow(group: GroupBreakdown): HTMLElement {
    const row = el('div', 'oc-breakdown-row');
    row.append(el('span', '', group.label));
    row.append(el('span', 'oc-num', `${group.steps} steps`));
    row.append(el('span', 'oc-num', `${fmtInt(group.generatedTokens)} gen`));
    row.append(el('span', 'oc-num', `${fmtInt(group.totalTokens)} total`));
    row.append(el('span', 'oc-num', fmtUsd(group.recordedCostUsd)));
    row.append(el('span', 'oc-num', fmtMs(group.avgTtftMs)));
    row.append(el('span', 'oc-num', fmtRate(group.generatedTps)));
    row.append(bar('Share', fmtUsd(group.recordedCostUsd), group.share));
    row.append(el('span', 'oc-muted', group.partial ? 'Partial' : 'Complete'));
    return row;
  }

  function toolRow(tool: ToolBreakdown): HTMLElement {
    const row = el('div', 'oc-breakdown-row');
    row.append(el('span', '', tool.name));
    row.append(el('span', 'oc-num', `${tool.calls} calls / ${tool.executed} executed`));
    row.append(el('span', 'oc-num', `${tool.completed} ok / ${tool.failed} failed / ${tool.unfinished} unfinished`));
    row.append(el('span', 'oc-num', unknown(tool.successRate, 3)));
    row.append(el('span', 'oc-num', `p50 ${fmtMs(tool.p50Ms)}`));
    row.append(el('span', 'oc-num', `p95 ${fmtMs(tool.p95Ms)}`));
    row.append(el('span', 'oc-num', fmtMs(tool.cumulativeRunMs)));
    return row;
  }

  function failureRow(summary: FailureSummary): HTMLElement {
    const row = el('div', 'oc-breakdown-row');
    row.append(el('span', 'oc-num', `Retries ${summary.retries}`));
    row.append(el('span', 'oc-num', `Failed steps ${summary.failedSteps}`));
    row.append(el('span', 'oc-num', `Failed executions ${summary.failedExecutions}`));
    row.append(el('span', 'oc-num', `Failed tools ${summary.failedTools}`));
    row.append(el('span', 'oc-num', `Interruptions ${summary.interruptions}`));
    row.append(el('p', 'oc-notice', summary.notice));
    return row;
  }

  async function load(append: boolean, requestGeneration: number): Promise<void> {
    const captured = current;
    if (!captured) return;
    for (const button of buttons) button.setAttribute('aria-selected', String(button.textContent === active));
    const pageCursor = append ? cursor : null;
    const query = new URLSearchParams({ scope: captured.scope, kind: active, limit: '20' });
    if (sortable()) query.set('sort', sort);
    if (pageCursor) query.set('cursor', pageCursor);
    let response;
    try {
      response = await serviceGet<Page<unknown>>(
        `/v1/session/${encodeURIComponent(captured.sessionId)}/breakdowns?${query.toString()}`
      );
    } catch {
      response = null;
    }
    // Tab/sort/selection changes bump generation and invalidate in-flight pages.
    if (requestGeneration !== generation || current !== captured) return;
    if (!append) { body.replaceChildren(); cursor = null; }
    const items = response?.ok && Array.isArray(response.data?.items) ? response.data.items : null;
    if (!response?.ok || !items) {
      if (!append) body.append(stateBlock('Breakdowns unavailable', 'Retry once; cached metrics are preserved.'));
      return;
    }
    for (const item of items) {
      if (active === 'tools') body.append(toolRow(item as ToolBreakdown));
      else if (active === 'failures') body.append(failureRow(item as FailureSummary));
      else body.append(groupRow(item as GroupBreakdown));
    }
    cursor = response.data.nextCursor;
    loadMore.hidden = !cursor;
    loadMore.textContent = response.data.overflowCount > 0
      ? `Load more (+${response.data.overflowCount})` : 'Load more';
    if (response.data.items.length === 0) body.append(el('p', 'oc-muted', 'No indexed groups yet.'));
  }

  return {
    async refresh(sessionId, scope) {
      const gen = ++generation;
      current = sessionId ? { sessionId, scope } : null;
      cursor = null;
      sortSelect.hidden = !sortable();
      if (!sessionId) {
        body.replaceChildren(stateBlock('No chat selected'));
        loadMore.hidden = true;
        return;
      }
      await load(false, gen);
    }
  };
}

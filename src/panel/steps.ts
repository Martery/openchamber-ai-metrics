import type { Page, Scope, StepRowDTO } from '../shared/contracts';
import { fmtInt, fmtMs, fmtRate, fmtUsd } from './components';
import { collapsible, el, stateBlock, unknown } from './ui';
import { serviceGet } from './host';

export type StepsView = {
  refresh: (sessionId: string | null, scope: Scope) => Promise<void>;
};

export function mountSteps(container: HTMLElement): StepsView {
  const section = collapsible('Steps', false);
  container.append(section.root);
  const list = el('div', 'oc-steps-list');
  section.body.append(list);
  let cursor: string | null = null;
  let current: { sessionId: string; scope: Scope } | null = null;
  let generation = 0;

  const loadMore = el('button', 'oc-button', 'Load more');
  loadMore.type = 'button';
  loadMore.addEventListener('click', () => { void fetchPage(true, generation); });
  section.body.append(loadMore);

  function row(step: StepRowDTO): HTMLElement {
    const card = el('details', 'oc-step');
    const summary = el('summary', 'oc-step-summary');
    summary.append(el('span', 'oc-step-id', step.messageId.slice(0, 12)));
    summary.append(el('span', 'oc-muted', [step.agent ?? 'Unknown', step.model ?? 'Unknown'].join(' · ')));
    summary.append(el('span', 'oc-num', `TTFT ${fmtMs(step.ttftMs)}`));
    summary.append(el('span', 'oc-num', `TPS ${fmtRate(step.generatedTps)}`));
    summary.append(el('span', 'oc-num', `Recorded cost ${fmtUsd(step.costUsd)}`));
    summary.append(el('span', 'oc-badge', step.status));
    card.append(summary);
    const detail = el('div', 'oc-step-detail');
    detail.append(el('div', 'oc-muted', `Stream ${fmtMs(step.streamMs)} · After stream ${fmtMs(step.afterStreamMs)}`));
    // Full token split — numeric only, no message content.
    detail.append(el('div', 'oc-muted',
      `Input ${fmtInt(step.inputTokens)} · Output ${fmtInt(step.outputTokens)} · Reasoning ${fmtInt(step.reasoningTokens)}`));
    detail.append(el('div', 'oc-muted',
      `Cache read ${fmtInt(step.cacheReadTokens)} · Cache write ${fmtInt(step.cacheWriteTokens)} · Prompt ${fmtInt(step.promptTokens)} · Generated ${fmtInt(step.generatedTokens)}`));
    detail.append(el('div', 'oc-muted', `Cache hit rate ${unknown(step.cacheHitRate, 4)}`));
    detail.append(el('div', 'oc-muted', `TTFT = firstToken − created · TPS = generatedTokens / stream seconds · cost is recorded, not invoice truth`));
    detail.append(el('div', 'oc-muted', `Coverage ${step.coverage.known}/${step.coverage.total}${step.coverage.complete ? '' : ' · Partial'} · data quality ${step.dataQualityCount}`));
    card.append(detail);
    return card;
  }

  async function fetchPage(append: boolean, requestGeneration: number): Promise<void> {
    const captured = current;
    if (!captured) return;
    const pageCursor = append ? cursor : null;
    const query = new URLSearchParams({ scope: captured.scope, limit: '20' });
    if (pageCursor) query.set('cursor', pageCursor);
    let response;
    try {
      response = await serviceGet<Page<StepRowDTO>>(
        `/v1/session/${encodeURIComponent(captured.sessionId)}/steps?${query.toString()}`
      );
    } catch {
      response = null;
    }
    // Ignore superseded responses from an earlier session/scope or page chain.
    if (requestGeneration !== generation || current !== captured) return;
    const items = response?.ok && Array.isArray(response.data?.items) ? response.data.items : null;
    if (!append) { list.replaceChildren(); cursor = null; }
    if (!response?.ok || !items) {
      if (!append) list.append(stateBlock('Steps unavailable', 'Retry once; cached metrics are preserved.'));
      return;
    }
    for (const step of items) list.append(row(step));
    cursor = response.data.nextCursor;
    loadMore.hidden = !cursor;
    if (response.data.overflowCount > 0) loadMore.textContent = `Load more (+${response.data.overflowCount})`;
  }

  return {
    async refresh(sessionId, scope) {
      const gen = ++generation;
      current = sessionId ? { sessionId, scope } : null;
      cursor = null;
      loadMore.hidden = true;
      if (!sessionId) {
        list.replaceChildren(stateBlock('No steps yet', 'Steps appear after an assistant step completes.'));
        return;
      }
      await fetchPage(false, gen);
    }
  };
}

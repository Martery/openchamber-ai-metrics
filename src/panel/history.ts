import type { Page, Scope, SessionListItem, SummaryDTO, StatusDTO, TreeRowDTO } from '../shared/contracts';
import { fmtInt, fmtUsd } from './components';
import { collapsible, el, shortId, stateBlock } from './ui';
import { mountSelect, mountButton } from '@openchamber/sdk/ui';

export type HistoryCallbacks = {
  onSelect: (sessionId: string) => void;
  onScope: (scope: Scope) => void;
  onBackfill: (mode: 'recent' | 'full') => void;
  onCancel: () => void;
  onRefresh: () => void;
  onLoadMoreSessions: () => void;
  onLoadMoreTree: () => void;
};

export type HistoryView = {
  update: (sessions: Page<SessionListItem>, selectedId: string | null, scope: Scope, summary: SummaryDTO | null,
    status: StatusDTO | null, tree: Page<TreeRowDTO> | null, busy: boolean) => void;
};

export function mountHistory(container: HTMLElement, callbacks: HistoryCallbacks): HistoryView {
  const root = el('section', 'oc-history');
  const controls = el('div', 'oc-controls');
  const pickerRoot = el('div', 'oc-control');
  const scopeRoot = el('div', 'oc-control');
  controls.append(pickerRoot, scopeRoot);
  root.append(controls);

  const picker = mountSelect(pickerRoot, {
    label: 'Chat', value: null, options: [], placeholder: 'Select a chat',
    onChange: (id) => callbacks.onSelect(id)
  });
  const scope = mountSelect(scopeRoot, {
    label: 'Scope', value: 'own',
    options: [{ id: 'own', label: 'This session' }, { id: 'tree', label: 'Chat + subagents' }],
    onChange: (id) => callbacks.onScope(id === 'tree' ? 'tree' : 'own')
  });

  const status = el('div', 'oc-status-line');
  status.setAttribute('aria-live', 'polite');
  root.append(status);

  const actions = el('div', 'oc-actions');
  const refresh = mountButton(actions, { label: 'Load chat metrics', size: 'sm', onClick: callbacks.onRefresh });
  const recent = mountButton(actions, { label: 'Load recent', variant: 'outline', size: 'sm', onClick: () => callbacks.onBackfill('recent') });
  const full = mountButton(actions, { label: 'Backfill full', variant: 'outline', size: 'sm', onClick: () => callbacks.onBackfill('full') });
  const cancel = mountButton(actions, { label: 'Pause', variant: 'ghost', size: 'sm', onClick: callbacks.onCancel });
  root.append(actions);

  const coverage = el('div', 'oc-coverage');
  root.append(coverage);

  const treeSection = collapsible('Subagents', false);
  root.append(treeSection.root);
  const treeList = el('div', 'oc-tree-list');
  treeSection.body.append(treeList);
  const treeMore = el('button', 'oc-button', 'Load more');
  treeMore.type = 'button';
  treeMore.addEventListener('click', callbacks.onLoadMoreTree);
  treeSection.body.append(treeMore);

  const sessionsSection = collapsible('Recent chats', false);
  root.append(sessionsSection.root);
  const sessionsList = el('div', 'oc-session-list');
  sessionsSection.body.append(sessionsList);
  const sessionsMore = el('button', 'oc-button', 'Load more');
  sessionsMore.type = 'button';
  sessionsMore.addEventListener('click', callbacks.onLoadMoreSessions);
  sessionsSection.body.append(sessionsMore);

  container.append(root);

  return {
    update(sessionPage, selectedId, currentScope, summary, statusDTO, tree, busy) {
      picker.update({
        value: selectedId,
        options: sessionPage.items.map((item) => ({
          id: item.sessionId,
          label: shortId(item.sessionId),
          hint: `${item.indexedSteps} steps · ${item.historyComplete ? 'complete' : 'partial'}`
        }))
      });
      scope.update({ value: currentScope });
      const capture = statusDTO?.captureState ?? 'unknown';
      status.textContent = `${capture}${summary?.historyCoverage.complete === false ? ' · Partial history' : ''}${statusDTO?.eventGapCount ? ' · Event gap' : ''}`;
      status.dataset.tone = capture;
      refresh.update({ disabled: busy || !selectedId });
      recent.update({ disabled: busy || !selectedId });
      full.update({ disabled: busy || !selectedId });
      cancel.update({ disabled: busy || !selectedId });

      const cov = summary?.historyCoverage;
      coverage.replaceChildren(cov
        ? el('p', 'oc-muted', `${cov.mode ?? 'no'} history · ${cov.indexedSessions}/${cov.discoveredSessions} sessions indexed · archived ${cov.archivedIncluded ? 'included' : 'excluded'}`)
        : stateBlock('No history indexed yet'));

      treeList.replaceChildren();
      if (currentScope === 'tree' && tree) {
        for (const item of tree.items) {
          // Selecting a row changes analytics scope only; never opens/mutates the chat.
          const row = el('button', 'oc-tree-row oc-tree-select');
          row.type = 'button';
          row.setAttribute('aria-label', `Scope analytics to ${item.sessionId}`);
          row.addEventListener('click', () => callbacks.onSelect(item.sessionId));
          row.append(el('span', '', `${shortId(item.sessionId)} · depth ${item.depth} · ${item.agent ?? 'Unknown'}`));
          row.append(el('span', 'oc-num', `${fmtInt(item.indexedSteps)} own / ${fmtInt(item.treeIndexedSteps)} tree`));
          row.append(el('span', 'oc-badge', item.state));
          row.append(el('span', 'oc-muted', `${item.historyComplete ? 'complete' : 'partial'}${item.marker !== 'none' ? ` · ${item.marker}` : ''}`));
          treeList.append(row);
        }
        if (tree.items.length === 0) treeList.append(el('p', 'oc-muted', 'No descendants indexed yet.'));
      } else treeList.append(el('p', 'oc-muted', 'Choose Chat + subagents to see the tree.'));
      treeMore.hidden = !tree?.nextCursor;

      sessionsList.replaceChildren();
      for (const item of sessionPage.items) {
        const row = el('div', 'oc-tree-row');
        row.append(el('span', '', shortId(item.sessionId)));
        row.append(el('span', 'oc-num', `${item.indexedSteps} steps`));
        row.append(el('span', 'oc-muted', item.historyComplete ? 'complete' : 'partial'));
        sessionsList.append(row);
      }
      if (sessionPage.items.length === 0) sessionsList.append(el('p', 'oc-muted', 'No recent chats known yet.'));
      sessionsMore.hidden = !sessionPage.nextCursor;
    }
  };
}

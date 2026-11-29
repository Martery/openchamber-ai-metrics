import type { HostTokens, StatusDTO, SummaryDTO } from '../shared/contracts';
import { fmtInt, fmtMs, fmtRate, fmtTime, fmtUsd } from './components';
import { bar, el, stateBlock } from './ui';
import { hostTokenMismatch, hostTokenTotal } from './host-tokens';

export type SummaryViewState = {
  summary: SummaryDTO | null;
  status: StatusDTO | null;
  loading: boolean;
  hasSession: boolean;
  offline: boolean;
  locale?: string;
  hostTokens?: HostTokens | null;
};

export type SummaryView = { update: (view: SummaryViewState) => void };

function tile(label: string): { root: HTMLDivElement; label: HTMLDivElement; value: HTMLDivElement; hint: HTMLDivElement } {
  const root = el('div', 'oc-tile');
  const labelNode = el('div', 'oc-label', label);
  const value = el('div', 'oc-value oc-num', '—');
  const hint = el('div', 'oc-hint', '');
  root.append(labelNode, value, hint);
  return { root, label: labelNode, value, hint };
}

export function mountSummary(container: HTMLElement): SummaryView {
  const root = el('section', 'oc-summary');
  const header = el('div', 'oc-header');
  header.append(el('span', 'oc-title', 'AI Metrics'));
  const stateLine = el('div', 'oc-status');
  stateLine.setAttribute('aria-live', 'polite');
  header.append(stateLine);
  root.append(header);

  const banner = el('div', 'oc-banner');
  banner.hidden = true;
  root.append(banner);

  const tiles = el('div', 'oc-tiles');
  const cost = tile('Recorded cost');
  const tokens = tile('Total tokens');
  const ttft = tile('Avg TTFT');
  const tps = tile('Avg generated TPS');
  tiles.append(cost.root, tokens.root, ttft.root, tps.root);
  root.append(tiles);

  const composition = el('div', 'oc-composition');
  root.append(composition);

  const detail = el('div', 'oc-detail');
  root.append(detail);

  const crossCheck = el('div', 'oc-crosscheck');
  crossCheck.hidden = true;
  root.append(crossCheck);

  const empty = el('div', 'oc-empty');
  root.append(empty);
  container.append(root);

  return {
    update({ summary, status, loading, hasSession, offline, locale, hostTokens = null }) {
      // Distinct, mutually exclusive state banner: offline > stale > partial.
      let notice: { tone: string; text: string } | null = null;
      if (offline) {
        notice = { tone: 'warning', text: `Offline — showing last successful update${status?.lastResyncAt ? ` at ${fmtTime(status.lastResyncAt, locale)}` : ''}.` };
      } else if (loading && summary) {
        notice = { tone: 'info', text: 'Refreshing cached metrics…' };
      } else if (summary && summary.historyCoverage.complete === false) {
        notice = { tone: 'info', text: `Partial history — ${summary.historyCoverage.indexedSessions}/${summary.historyCoverage.discoveredSessions} sessions indexed. Use Backfill full to continue.` };
      }
      banner.hidden = !notice;
      if (notice) {
        banner.textContent = notice.text;
        banner.dataset.tone = notice.tone;
      }

      const capture = status?.captureState ?? (loading ? 'updating' : offline ? 'offline' : 'unavailable');
      const parts = [capture];
      if (summary?.historyCoverage.complete === false) parts.push('Partial history');
      if (offline) parts.push('Offline');
      stateLine.textContent = parts.join(' · ');
      stateLine.dataset.tone = capture;

      if (!summary) {
        if (!hasSession) {
          empty.replaceChildren(stateBlock(
            'No session selected',
            'AI Metrics follows the open chat. Choose a chat from the picker or open a chat in OpenChamber to see its metrics.'
          ));
        } else if (loading) {
          empty.replaceChildren(stateBlock('Loading metrics…', 'Reading local metric rows for this chat.'));
        } else {
          empty.replaceChildren(stateBlock(
            'No metrics yet',
            'Live steps appear here after an assistant step completes. Choose Load chat metrics to start with recent history.'
          ));
        }
        cost.value.textContent = '—'; tokens.value.textContent = '—';
        ttft.value.textContent = '—'; tps.value.textContent = '—';
        composition.replaceChildren();
        detail.replaceChildren();
        crossCheck.hidden = true;
        return;
      }

      empty.replaceChildren();
      cost.value.textContent = fmtUsd(summary.sessionRecordedCost.value);
      cost.label.textContent = `Recorded cost · ${summary.costLabel}`;
      cost.hint.textContent = summary.sessionRecordedCost.coverage.complete
        ? 'Provider-reported or catalog estimate; not invoice truth'
        : 'Partial coverage · provider-reported or catalog estimate; not invoice truth';
      tokens.value.textContent = fmtInt(summary.totalTokens.value);
      tokens.hint.textContent = summary.totalTokens.coverage.complete ? 'Complete history' : 'Partial coverage';
      ttft.value.textContent = fmtMs(summary.avgTtftMs.value);
      ttft.hint.textContent = `n=${summary.avgTtftMs.coverage.known}/${summary.avgTtftMs.coverage.total}`;
      tps.value.textContent = fmtRate(summary.generatedTps.value);
      tps.hint.textContent = `n=${summary.generatedTps.coverage.known}/${summary.generatedTps.coverage.total}`;

      // Tolerate an older cached snapshot that predates the token-split DTO.
      const emptyMeasure = { value: null, coverage: { known: 0, total: 0, complete: false } };
      const comp = summary.tokenComposition ?? {
        input: emptyMeasure, output: emptyMeasure, reasoning: emptyMeasure,
        cacheRead: emptyMeasure, cacheWrite: emptyMeasure, cacheHitRate: emptyMeasure
      };
      const splitParts = [comp.input.value, comp.output.value, comp.reasoning.value, comp.cacheRead.value, comp.cacheWrite.value];
      const splitTotal = splitParts.every((value) => value !== null)
        ? splitParts.reduce<number>((sum, value) => sum + (value ?? 0), 0) : summary.totalTokens.value;
      const splitFraction = (value: number | null): number | null =>
        value === null || !splitTotal ? null : value / splitTotal;

      composition.replaceChildren(
        el('div', 'oc-muted', 'Cumulative step time'),
        bar('Stream', fmtMs(summary.streamMs.value), summary.streamMs.value === null || summary.afterStreamMs.value === null ? null
          : summary.streamMs.value / Math.max(1, summary.streamMs.value + summary.afterStreamMs.value)),
        bar('After stream', fmtMs(summary.afterStreamMs.value), summary.afterStreamMs.value === null || summary.streamMs.value === null ? null
          : summary.afterStreamMs.value / Math.max(1, summary.streamMs.value + summary.afterStreamMs.value)),
        bar('Tool occupied', fmtMs(summary.toolOccupiedMs.value),
          summary.toolOccupiedMs.coverage.complete && summary.streamMs.value && summary.toolOccupiedMs.value !== null
            ? summary.toolOccupiedMs.value / summary.streamMs.value : null),
        el('div', 'oc-muted', 'Step-attributed token split'),
        bar('Uncached input', fmtInt(comp.input.value), splitFraction(comp.input.value)),
        bar('Output', fmtInt(comp.output.value), splitFraction(comp.output.value)),
        bar('Reasoning', fmtInt(comp.reasoning.value), splitFraction(comp.reasoning.value)),
        bar('Cache read', fmtInt(comp.cacheRead.value), splitFraction(comp.cacheRead.value)),
        bar('Cache write', fmtInt(comp.cacheWrite.value), splitFraction(comp.cacheWrite.value)),
        bar('Cache hit rate', comp.cacheHitRate.value === null ? '—' : `${(comp.cacheHitRate.value * 100).toFixed(1)}%`, comp.cacheHitRate.value),
        el('div', 'oc-muted', `Split coverage: input ${comp.input.coverage.known}/${comp.input.coverage.total}, cache read ${comp.cacheRead.coverage.known}/${comp.cacheRead.coverage.total}, cache hit ${comp.cacheHitRate.coverage.known}/${comp.cacheHitRate.coverage.total}.`)
      );

      const rec = summary.reconciliation;
      detail.replaceChildren(
        el('div', 'oc-detail-row', `${rec.labels.assistant}: ${fmtUsd(rec.assistantRecordedCost.value)}`),
        el('div', 'oc-detail-row', `${rec.labels.compaction}: ${fmtUsd(rec.compactionRecordedCost.value)}`),
        el('div', 'oc-detail-row', `${rec.labels.remainder}: ${fmtUsd(rec.unattributedRemainder.value)}`),
        el('div', 'oc-detail-row', `Tool occupied: ${fmtMs(summary.toolOccupiedMs.value)} · Other after stream: ${fmtMs(summary.otherAfterStreamMs.value)}`),
        el('div', 'oc-detail-row', `Data quality: ${summary.dataQualityCount}`),
        el('div', 'oc-detail-row', `Retries: ${summary.failures.retries} · Failed steps: ${summary.failures.failedSteps} · Failed tools: ${summary.failures.failedTools}`),
        el('p', 'oc-notice', rec.labels.caveat),
        el('p', 'oc-notice', summary.failures.notice)
      );

      const hostTotal = hostTokenTotal(hostTokens);
      if (hostTotal !== null) {
        crossCheck.hidden = false;
        crossCheck.replaceChildren(
          el('span', 'oc-muted', 'OpenChamber cumulative'),
          el('span', 'oc-num', fmtInt(hostTotal)),
          el('span', 'oc-badge', hostTokenMismatch(hostTokens, summary) ? 'Mismatch' : 'Cross-check')
        );
      } else crossCheck.hidden = true;
    }
  };
}

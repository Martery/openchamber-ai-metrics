import type { ReconciliationDTO } from '../shared/contracts';
import { fmtUsd } from './components';
import { collapsible, el } from './ui';

export type ReconciliationView = { update: (value: ReconciliationDTO | null) => void };

export function mountReconciliation(container: HTMLElement): ReconciliationView {
  const section = collapsible('Cost reconciliation', false);
  container.append(section.root);
  const rows = el('div', 'oc-recon-rows');
  section.body.append(rows);
  const caveat = el('p', 'oc-notice', 'Recorded cost — provider-reported or catalog estimate; not invoice truth.');
  section.body.append(caveat);
  const warning = el('div', 'oc-banner', 'Totals differ; remainder is unattributed.');
  warning.hidden = true;
  section.body.append(warning);

  return {
    update(value) {
      rows.replaceChildren();
      if (!value) {
        rows.append(el('p', 'oc-muted', 'No cost observations yet.'));
        warning.hidden = true;
        return;
      }
      const entries = [
        [value.labels.assistant, value.assistantRecordedCost.value, value.assistantRecordedCost.coverage],
        [value.labels.compaction, value.compactionRecordedCost.value, value.compactionRecordedCost.coverage],
        [value.labels.session, value.sessionRecordedCost.value, value.sessionRecordedCost.coverage],
        [value.labels.remainder, value.unattributedRemainder.value, value.unattributedRemainder.coverage]
      ] as const;
      for (const [label, amount, coverage] of entries) {
        const line = el('div', 'oc-recon-row');
        line.append(el('span', '', label));
        line.append(el('span', 'oc-num', fmtUsd(amount)));
        line.append(el('span', 'oc-muted', coverage.complete ? 'complete' : `partial ${coverage.known}/${coverage.total}`));
        rows.append(line);
      }
      caveat.textContent = value.labels.caveat;
      warning.hidden = !value.discrepancyWarning;
    }
  };
}

import type { FailureEventDTO } from '../shared/contracts';
import { el, stateBlock, unknown } from './ui';
import { collapsible } from './ui';

export type FailuresView = { update: (events: FailureEventDTO[]) => void };

const labels: Record<FailureEventDTO['kind'], string> = {
  retry: 'Retry',
  execution_failed: 'Execution failed',
  execution_interrupted: 'Interruption',
  step_failed: 'Step failed',
  tool_failed: 'Tool failed'
};

export function mountFailures(container: HTMLElement): FailuresView {
  const section = collapsible('Retries & failures', false);
  container.append(section.root);
  const notice = el('p', 'oc-notice',
    'Retries are complete only for the period observed live. Earlier retries may be missing.');
  section.body.append(notice);
  const list = el('div', 'oc-failure-list');
  section.body.append(list);

  return {
    update(events) {
      list.replaceChildren();
      if (events.length === 0) {
        list.append(stateBlock('No retry or failure events', 'Only structured event types are shown; no message content is stored.'));
        return;
      }
      for (const event of events) {
        const row = el('div', 'oc-failure-row');
        row.append(el('span', 'oc-badge', labels[event.kind]));
        row.append(el('span', 'oc-num', event.at === null ? '—' : new Date(event.at).toLocaleTimeString()));
        row.append(el('span', '', event.sessionId.slice(0, 12)));
        row.append(el('span', 'oc-muted', `${event.agent ?? 'Unknown'} · ${event.model ?? 'Unknown'}`));
        if (event.attempt !== null) row.append(el('span', 'oc-num', `attempt ${event.attempt}`));
        // Structured error classification only: never a raw error string or body.
        row.append(el('span', 'oc-muted', event.errorType ? `type ${event.errorType}` : 'type —'));
        row.append(el('span', 'oc-muted', `status ${unknown(event.errorStatus)}`));
        list.append(row);
      }
    }
  };
}

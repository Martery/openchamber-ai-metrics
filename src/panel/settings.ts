import type { SettingsDTO } from '../shared/contracts';
import { collapsible, el } from './ui';
import { serviceGet, servicePost } from './host';

export type SettingsView = { refresh: () => Promise<void> };

export function mountSettings(container: HTMLElement, callbacks: { onClear?: () => void } = {}): SettingsView {
  const section = collapsible('Settings & privacy', false);
  container.append(section.root);

  const notice = el('p', 'oc-notice',
    'This extension reads OpenCode messages to compute metrics, but stores only numeric measurements and identifiers. It never stores conversation or tool content. The local service has access to content while processing it.');
  section.body.append(notice);

  const retention = el('select', 'oc-input');
  retention.setAttribute('aria-label', 'Retention');
  for (const value of [7, 30, 90, 'forever'] as const) {
    const option = el('option', '', value === 'forever' ? 'Forever' : `${value} days`);
    option.value = String(value);
    retention.append(option);
  }
  const archived = el('input', 'oc-switch');
  archived.type = 'checkbox';
  archived.id = 'oc-include-archived';
  const archivedLabel = el('label', 'oc-field', 'Include archived chats');
  archivedLabel.htmlFor = archived.id;
  archivedLabel.prepend(archived);

  const limit = el('input', 'oc-input');
  limit.type = 'number';
  limit.min = '1';
  limit.max = '100';
  limit.setAttribute('aria-label', 'Backfill page size');

  const save = el('button', 'oc-button', 'Save settings');
  save.type = 'button';
  const status = el('p', 'oc-muted', '');
  status.setAttribute('role', 'status');

  const clearWrap = el('div', 'oc-clear');
  const confirm = el('input', 'oc-input');
  confirm.type = 'text';
  confirm.placeholder = 'Type CLEAR_METRICS';
  confirm.setAttribute('aria-label', 'Confirmation to clear metrics');
  const clear = el('button', 'oc-button', 'Clear metric data');
  clear.type = 'button';
  clearWrap.append(el('p', 'oc-muted', 'Clear local metric rows and sync state.'), confirm, clear);

  section.body.append(retention, archivedLabel, limit, save, status, clearWrap);

  save.addEventListener('click', () => {
    const value = retention.value === 'forever' ? 'forever' : Number(retention.value);
    void servicePost('/v1/settings', { retentionDays: value, includeArchived: archived.checked, backfillLimit: Number(limit.value) || 50 })
      .then((result) => { status.textContent = result.ok ? 'Settings saved.' : 'Could not save settings.'; });
  });
  clear.addEventListener('click', () => {
    if (confirm.value !== 'CLEAR_METRICS') {
      status.textContent = 'Type CLEAR_METRICS to confirm.';
      return;
    }
    void servicePost('/v1/data/clear', { confirmation: confirm.value }).then((result) => {
      status.textContent = result.ok ? 'Metric data cleared.' : 'Could not clear data.';
      confirm.value = '';
      if (result.ok) callbacks.onClear?.();
    });
  });

  return {
    async refresh() {
      const result = await serviceGet<SettingsDTO>('/v1/settings');
      if (!result.ok) return;
      retention.value = String(result.data.retentionDays);
      archived.checked = result.data.includeArchived;
      limit.value = String(result.data.backfillLimit);
    }
  };
}

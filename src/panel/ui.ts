export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, className?: string, text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Collapsible section using native details/summary for keyboard and screen-reader support. */
export function collapsible(title: string, open = false): { root: HTMLDetailsElement; body: HTMLDivElement } {
  const root = el('details', 'oc-section');
  root.open = open;
  const summary = el('summary', 'oc-section-title', title);
  const body = el('div', 'oc-section-body');
  root.append(summary, body);
  return { root, body };
}

/** Compact bar with a text value and accessible label; no chart dependency. */
export function bar(label: string, value: string, fraction: number | null): HTMLElement {
  const row = el('div', 'oc-bar-row');
  const caption = el('span', 'oc-bar-caption');
  caption.append(el('span', 'oc-bar-label', label), el('span', 'oc-bar-value oc-num', value));
  const track = el('div', 'oc-bar-track');
  track.setAttribute('role', 'img');
  track.setAttribute('aria-label', `${label}: ${value}`);
  const fill = el('div', 'oc-bar-fill');
  const pct = fraction === null ? 0 : Math.max(0, Math.min(100, fraction * 100));
  fill.style.width = `${pct}%`;
  track.append(fill);
  row.append(caption, track);
  return row;
}

export function unknown(value: number | string | null | undefined, digits?: number): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  return digits === undefined ? String(value) : value.toFixed(digits);
}

export function shortId(id: string): string { return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id; }

/** Empty/loading/error state helper: no zero-valued analytics before data arrives. */
export function stateBlock(title: string, body?: string): HTMLElement {
  const root = el('div', 'oc-state');
  root.append(el('div', 'oc-state-title', title));
  if (body) root.append(el('p', 'oc-muted', body));
  return root;
}

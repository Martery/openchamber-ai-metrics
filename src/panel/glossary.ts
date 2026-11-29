import { collapsible, el } from './ui';

const definitions: Array<[string, string]> = [
  ['TTFT', 'firstToken − created; measured from assistant-step creation, not pure network latency.'],
  ['Stream time', 'streamed − firstToken; generation only.'],
  ['After stream', 'completed − streamed; tools, waiting, scheduling and finalization.'],
  ['Generated TPS', 'generated tokens ÷ valid stream seconds over a matched cohort.'],
  ['Visible TPS', 'visible output tokens ÷ valid stream seconds over a matched cohort.'],
  ['Cache hit rate', 'cache read ÷ (input + cache read + cache write).'],
  ['Recorded cost', 'OpenCode-recorded USD; provider-reported or catalog estimate, not invoice truth.'],
  ['Unattributed remainder', 'session cumulative cost minus indexed assistant and compaction cost; never allocated to a model.'],
  ['Partial history', 'Some indexed pages or sessions are missing; values are not zero-filled.']
];

export function mountGlossary(container: HTMLElement): void {
  const section = collapsible('Formula glossary', false);
  for (const [term, definition] of definitions) {
    const row = el('div', 'oc-glossary-row');
    row.append(el('dt', '', term), el('dd', '', definition));
    section.body.append(row);
  }
  container.append(section.root);
}

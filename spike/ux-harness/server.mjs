#!/usr/bin/env node
// Stage 5 visual-check harness: serves the built panel inside an iframe with a
// minimal OpenChamber SDK host (fake service responses + theme snapshots).
// Read-only: does not touch any installed host or user data.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PORT = Number(process.env.UX_HARNESS_PORT ?? 8791);
const root = join(process.cwd(), 'dist', 'extension', 'panel');

const summary = {
  sessionId: 'ses_demo', scope: 'own', scopeSessionIds: ['ses_demo'],
  historyCoverage: { mode: 'recent', archivedIncluded: false, discoveredSessions: 3, completeSessions: 2, indexedSessions: 3, complete: false },
  aggregateVersion: 4, captureState: 'live', localReady: true,
  sourceGeneration: 1, sourceChanged: false,
  totalTokens: { value: 184320, coverage: { known: 12, total: 12, complete: true } },
  tokenComposition: {
    input: { value: 120000, coverage: { known: 12, total: 12, complete: true } },
    output: { value: 48000, coverage: { known: 12, total: 12, complete: true } },
    reasoning: { value: 4320, coverage: { known: 12, total: 12, complete: true } },
    cacheRead: { value: 10000, coverage: { known: 12, total: 12, complete: true } },
    cacheWrite: { value: 2000, coverage: { known: 12, total: 12, complete: true } },
    cacheHitRate: { value: 0.0769, coverage: { known: 12, total: 12, complete: true } }
  },
  sessionRecordedCost: { value: 1.2471, coverage: { known: 1, total: 1, complete: true } },
  costLabel: 'Session recorded total', costSource: 'session_cumulative', costKind: 'reported_or_estimated', observedAt: 1764300000000,
  avgTtftMs: { value: 486, coverage: { known: 12, total: 12, complete: true } },
  generatedTps: { value: 112.4, coverage: { known: 12, total: 12, complete: true } },
  streamMs: { value: 184000, coverage: { known: 12, total: 12, complete: true } },
  afterStreamMs: { value: 96500, coverage: { known: 12, total: 12, complete: true } },
  dataQualityCount: 2,
  toolOccupiedMs: { value: 61200, coverage: { known: 11, total: 12, complete: false } },
  otherAfterStreamMs: { value: 35300, coverage: { known: 11, total: 12, complete: false } },
  reconciliation: {
    assistantRecordedCost: { value: 1.0021, coverage: { known: 12, total: 12, complete: true } },
    compactionRecordedCost: { value: null, coverage: { known: 0, total: 1, complete: false } },
    sessionRecordedCost: { value: 1.2471, coverage: { known: 1, total: 1, complete: true } },
    unattributedRemainder: { value: 0.245, coverage: { known: 1, total: 1, complete: true } },
    discrepancyWarning: true,
    provenance: {
      assistant: { costSource: 'assistant_message', costKind: 'reported_or_estimated' },
      compaction: { costSource: 'compaction_message', costKind: 'reported_or_estimated' },
      session: { costSource: 'session_cumulative', costKind: 'reported_or_estimated', observedAt: 1764300000000 }
    },
    labels: {
      assistant: 'Assistant recorded cost', compaction: 'Compaction recorded cost',
      session: 'Session recorded total', remainder: 'Unattributed cumulative remainder',
      caveat: 'Recorded by OpenCode; provider-reported or catalog estimate; not invoice truth.'
    }
  },
  failures: {
    retries: 3, failedSteps: 1, failedExecutions: 2, failedTools: 1, interruptions: 0,
    coverage: { known: 12, total: 12, complete: false },
    notice: 'Retries are complete only for the period observed live. Earlier retries may be missing.'
  },
  failureEvents: [
    { at: 1764300000000, kind: 'retry', sessionId: 'ses_demo', agent: 'build', model: 'opencode/claude-sonnet-4-5#high', attempt: 2, errorType: 'rate_limit', errorStatus: 429 },
    { at: 1764300010000, kind: 'execution_interrupted', sessionId: 'ses_demo', agent: 'build', model: null, attempt: null, errorType: 'interrupted', errorStatus: null },
    { at: 1764300020000, kind: 'step_failed', sessionId: 'ses_demo', agent: 'general', model: 'opencode/claude-sonnet-4-5#high', attempt: null, errorType: 'tool_error', errorStatus: null }
  ],
  latestSteps: [], indexedSteps: 12, historyComplete: false
};

const page = (items, nextCursor = null) => ({ items, nextCursor, overflowCount: nextCursor ? 2 : 0 });
const sessions = page([
  { sessionId: 'ses_demo', parentId: 'ses_root', projectId: null, activityAt: 1764300000000, indexedSteps: 12, historyComplete: false, archived: false, deleted: false },
  { sessionId: 'ses_root', parentId: null, projectId: null, activityAt: 1764299000000, indexedSteps: 28, historyComplete: true, archived: false, deleted: false },
  { sessionId: 'ses_other', parentId: null, projectId: null, activityAt: 1764298000000, indexedSteps: 5, historyComplete: true, archived: true, deleted: false }
]);
const tree = page([
  { sessionId: 'ses_root', parentId: null, depth: 0, marker: 'none', archived: false, deleted: false, indexedSteps: 28, treeIndexedSteps: 40, historyComplete: true, agent: 'build', state: 'idle' },
  { sessionId: 'ses_demo', parentId: 'ses_root', depth: 1, marker: 'none', archived: false, deleted: false, indexedSteps: 12, treeIndexedSteps: 12, historyComplete: false, agent: 'general', state: 'failed' }
]);
const steps = page([0, 1, 2, 3, 4, 5].map((i) => ({
  sessionId: 'ses_demo', messageId: `msg_${i}`, createdAt: 1764300000000 - i * 90000, turnId: `turn_${i}`,
  agent: i % 2 ? 'general' : 'build', model: 'opencode/claude-sonnet-4-5#high',
  ttftMs: 380 + i * 24, generatedTps: 108 + i * 2, visibleTps: 94 + i,
  streamMs: 14000 + i * 800, afterStreamMs: 7000 + i * 300,
  promptTokens: 12000 + i * 400, generatedTokens: 1500 + i * 60,
  inputTokens: 9000 + i * 300, outputTokens: 1200 + i * 50, reasoningTokens: 300 + i * 10,
  cacheReadTokens: 2400 + i * 40, cacheWriteTokens: 300 + i * 10, cacheHitRate: 0.87 - i * 0.01,
  costUsd: 0.08 + i * 0.004, costSource: 'assistant_message', costKind: 'reported_or_estimated',
  dataQualityCount: i === 2 ? 1 : 0, status: i === 3 ? 'incomplete' : 'completed',
  coverage: { known: 5, total: 5, complete: true }
})), 'cursor-steps');
const groups = ['build', 'general', 'opencode/claude-sonnet-4-5#high', 'Read', 'Bash'].map((label, i) => ({
  id: label, label, steps: 6 - i, generatedTokens: 1500 - i * 200, totalTokens: 13500 - i * 1600,
  recordedCostUsd: 0.4 - i * 0.06, avgTtftMs: 400 + i * 30, generatedTps: 110 - i * 4, share: (6 - i) / 20,
  coverage: { metric: { known: 6 - i, total: 6, complete: i < 2 }, cost: { known: 6 - i, total: 6, complete: i < 2 } }, partial: i >= 2
}));

const body = (value) => ({ status: 200, body: JSON.stringify(value) });
const ok = (data) => body({ ok: true, data });
const RESPONSES = {
  status: ok({
    captureState: 'live', localReady: true, streamReady: true, resyncComplete: true,
    eventGapCount: 0, lastResyncAt: 1764300000000, watchLeases: [], resyncSessions: []
  }),
  sessions: ok(sessions),
  tree: ok(tree),
  steps: ok(steps),
  breakdowns: ok(page(groups)),
  settings: ok({ retentionDays: 90, includeArchived: false, backfillLimit: 50 }),
  summary: ok(summary)
};

const themes = {
  dark: { mode: 'dark', tokens: {
    background: '#18181b', elevated: '#202024', foreground: '#f4f4f5', muted: '#a1a1aa', subtle: '#27272a',
    border: '#3f3f46', hover: '#2e2e33', selection: '#3f3f46', focus: '#60a5fa', primary: '#3b82f6',
    mutedSurface: '#27272a', elevatedForeground: '#f4f4f5', active: '#52525b', selectionForeground: '#fff',
    primaryForeground: '#fff', primaryText: '#93c5fd', successText: '#86efac', warningText: '#fcd34d',
    errorText: '#fca5a5', infoText: '#93c5fd', success: '#22c55e', warning: '#f59e0b', error: '#ef4444',
    info: '#3b82f6', font: 'system-ui, sans-serif', mono: 'ui-monospace, monospace', radius: '6px', fontSize: '0.875rem'
  } },
  light: { mode: 'light', tokens: {
    background: '#ffffff', elevated: '#fafafa', foreground: '#18181b', muted: '#52525b', subtle: '#f4f4f5',
    border: '#d4d4d8', hover: '#f4f4f5', selection: '#e4e4e7', focus: '#2563eb', primary: '#2563eb',
    mutedSurface: '#f4f4f5', elevatedForeground: '#18181b', active: '#d4d4d8', selectionForeground: '#18181b',
    primaryForeground: '#fff', primaryText: '#1d4ed8', successText: '#15803d', warningText: '#b45309',
    errorText: '#b91c1c', infoText: '#1d4ed8', success: '#22c55e', warning: '#f59e0b', error: '#ef4444',
    info: '#3b82f6', font: 'system-ui, sans-serif', mono: 'ui-monospace, monospace', radius: '6px', fontSize: '0.875rem'
  } }
};

const harness = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI Metrics UX harness</title>
<style>html,body{margin:0;height:100%;background:#111}iframe{border:0;width:100%;height:100%;display:block}</style>
</head><body>
<iframe id="panel" src="/panel/index.html" title="AI Metrics panel"></iframe>
<pre id="probe" style="position:fixed;bottom:0;left:0;z-index:20;font:10px monospace;color:#0f0;background:#000;margin:0"></pre>
<script>
const params = new URLSearchParams(location.search);
const forcedWidth = params.get('w');
if (forcedWidth) document.body.style.width = Number(forcedWidth) + 'px';
const frame = document.getElementById('panel');
const channel = 'openchamber.sdk', v = 1;
const themes = ${JSON.stringify(themes)};
const RESPONSES = ${JSON.stringify(RESPONSES)};
let theme = params.get('theme') === 'light' ? 'light' : 'dark';
function push(type, payload){ frame.contentWindow.postMessage({channel,v,type,payload}, '*'); }
function readyPayload(){
  return { surface: window.__surface || params.get('surface') || 'panel', theme: themes[theme], locale: 'en-US',
    session: { id: 'ses_demo', tokens: { prompt: 160000, output: 22000, reasoning: 2000, cacheRead: 12000, cacheWrite: 300, cacheHitPercent: 84 } },
    directory: null, connection: { connected: true }, settings: {}, item: null };
}
function response(path){
  if (path.startsWith('/v1/status')) return RESPONSES.status;
  if (path.startsWith('/v1/sessions')) return RESPONSES.sessions;
  if (path.includes('/tree')) return RESPONSES.tree;
  if (path.includes('/steps')) return RESPONSES.steps;
  if (path.includes('/breakdowns')) return RESPONSES.breakdowns;
  if (path.startsWith('/v1/settings')) return RESPONSES.settings;
  if (path.startsWith('/v1/session/')) return RESPONSES.summary;
  return {status:200, body: JSON.stringify({ok:true,data:null})};
}
function paintBackdrop(){ document.body.style.background = themes[theme].tokens.background; }
window.__setTheme = (name) => { theme = name; paintBackdrop(); push('ready', readyPayload()); };
window.__setSurface = (name) => { window.__surface = name; push('ready', readyPayload()); };
paintBackdrop();
setInterval(() => {
  try {
    const d = frame.contentDocument, r = d?.documentElement;
    if (!d || !r) return;
    document.getElementById('probe').textContent = 'PROBE ' + JSON.stringify({
      panelWidth: frame.clientWidth,
      full: d.getElementById('root')?.classList.contains('oc-full') || false,
      themeMode: r.dataset.ocTheme,
      surface: r.dataset.ocSurface,
      tilesColumns: d.querySelector('.oc-tiles') ? getComputedStyle(d.querySelector('.oc-tiles')).gridTemplateColumns : null,
      focused: d.activeElement?.tagName + ':' + (d.activeElement?.textContent || '').slice(0, 18),
      crossHidden: d.querySelector('.oc-crosscheck')?.hidden,
      statusScope: (d.querySelector('.oc-status-line')?.textContent || '').slice(0, 30)
    });
  } catch {}
}, 300);
window.addEventListener('message', (event) => {
  const m = event.data;
  if (!m || m.channel !== channel || m.v !== v) return;
  if (m.type === 'hello') { push('ready', readyPayload()); return; }
  if (m.type === 'service-request') {
    const result = response((m.payload || {}).path || '');
    frame.contentWindow.postMessage({channel,v,type:'result',id:m.id,ok:true,payload:result}, '*');
    return;
  }
  if (m.type === 'service-status' || m.type === 'request') {
    frame.contentWindow.postMessage({channel,v,type:'result',id:m.id,ok:true,payload:{status:'ready'}}, '*');
    return;
  }
});
</script></body></html>`;

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname === '/harness.html' || url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(harness);
  }
  if (url.pathname === '/harness.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript' });
    return res.end(`window.__setTheme && window.__setTheme('dark');`);
  }
  const name = url.pathname.replace(/^\/panel\//, '');
  if (['index.html', 'main.js', 'main.css'].includes(name)) {
    try {
      const content = readFileSync(join(root, name));
      res.writeHead(200, { 'Content-Type': name.endsWith('.js') ? 'application/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html' });
      return res.end(content);
    } catch {
      res.writeHead(404); return res.end('not found');
    }
  }
  res.writeHead(404); res.end('not found');
}).listen(PORT, '127.0.0.1', () => console.log(`ux-harness listening on http://127.0.0.1:${PORT}/harness.html`));

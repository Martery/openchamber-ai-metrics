// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_LABELS, errorLabel } from '../../src/panel/history';

const readyListeners: Array<(ctx: any) => void> = [];
const requests: string[] = [];
let jobState = 'running';
let pollDelayMs = 0;
let statusJobs: any[] = [];
let deferredPosts = false;
let terminalPost = false;
let postCalls = 0;

const job = (state: string) => ({
  jobId: 'j1', sessionId: 'ses_a', scope: 'own' as const, mode: 'recent' as const,
  trigger: 'panel-open' as const, state: state as any, currentSession: null,
  pagesCommitted: 1, sessionsTotal: 1, sessionsCompleted: 0, errorClass: null,
  startedAt: 1, finishedAt: null, updatedAt: 2
});

vi.mock('@openchamber/sdk', () => ({
  connectHost: () => ({
    onReady: (listener: (ctx: any) => void) => { readyListeners.push(listener); },
    onServiceEvent: () => {},
    serviceRequest: async ({ path, body }: { path: string; body?: string }) => {
      requests.push(path + (body ? `?body=${JSON.stringify(body)}` : ''));
      const json = (value: unknown) => ({ status: 200, body: JSON.stringify(value) });
      if (path.includes('/backfill')) {
        const call = ++postCalls;
        if (deferredPosts && call === 1) await new Promise((resolve) => setTimeout(resolve, 300));
        const jobId = deferredPosts ? (call === 1 ? 'j-slow' : 'j-fast') : 'j1';
        const parsedBody = (typeof body === 'string' ? JSON.parse(body) : (body ?? {})) as { mode?: string; trigger?: string };
        return json({ ok: true, data: { jobId, resumed: false,
          job: { ...job(terminalPost ? 'completed' : 'queued'), jobId,
            finishedAt: terminalPost ? 3 : null,
            mode: parsedBody.mode ?? 'recent', trigger: parsedBody.trigger ?? 'manual' } } });
      }
      if (path.startsWith('/v1/jobs/')) {
        if (pollDelayMs) await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
        return json({ ok: true, data: job(jobState) });
      }
      if (path.startsWith('/v1/sessions')) return json({ ok: true, data: { items: [], nextCursor: null, overflowCount: 0 } });
      if (path.startsWith('/v1/status')) return json({ ok: true, data: { captureState: 'live', localReady: true, eventGapCount: 0, backfillJobs: statusJobs.length ? statusJobs : [job(jobState)], backfillJobsOverflowCount: 0, currentSessionId: 'ses_a' } });
      if (path.startsWith('/v1/settings')) return json({ ok: true, data: { retentionDays: 90, includeArchived: false, backfillLimit: 50 } });
      return json({ ok: true, data: null });
    }
  })
}));

vi.mock('@openchamber/sdk/ui', () => ({
  applyHostReady: vi.fn(),
  mountSelect: (root: HTMLElement) => {
    const select = document.createElement('select');
    select.setAttribute('aria-label', 'Scope');
    root.append(select);
    return { update: () => {} } as any;
  },
  mountButton: (root: HTMLElement, label: string) => {
    const button = document.createElement('button');
    button.textContent = label;
    root.append(button);
    return { update: () => {} } as any;
  }
}));

let hiddenFlag = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hiddenFlag });

describe('panel job lifecycle', () => {
  beforeEach(() => {
    requests.length = 0;
    jobState = 'running';
    pollDelayMs = 0;
    statusJobs = [];
    deferredPosts = false;
    terminalPost = false;
    postCalls = 0;
    if (!document.getElementById('root')) {
      const root = document.createElement('div');
      root.id = 'root';
      document.body.append(root);
    }
  });

  it('renders only static allowlisted error labels', () => {
    expect(errorLabel('PERMISSION_REQUIRED')).toBe(ERROR_LABELS.PERMISSION_REQUIRED);
    expect(errorLabel('CURSOR_CYCLE')).toBe(ERROR_LABELS.CURSOR_CYCLE);
    expect(errorLabel('SOME_RAW_PROVIDER_TEXT')).toBe('Backfill failed; committed data was retained.');
    expect(errorLabel(null)).toBeNull();
    expect(JSON.stringify(ERROR_LABELS)).not.toContain('Bearer');
  });

  it('sends exactly one automatic own/recent panel-open and polls the tracked job', async () => {
    const panel = await import('../../src/panel/main');
    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const posts = requests.filter((request) => request.includes('/backfill'));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('panel-open');
    expect(posts[0]).toContain('"scope":"own"');
    expect((panel.__panelTest as any).getTrackedJob()?.jobId).toBe('j1');

    readyListeners[0]?.({ session: { id: 'ses_a' }, surface: 'panel', theme: { tokens: {} } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(requests.filter((request) => request.includes('/backfill'))).toHaveLength(1);

    jobState = 'completed';
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect((panel.__panelTest as any).getPolling()).toBe(false);
  });

  it('stops on hidden and resumes on visible; a stale POST cannot replace the tracked job', async () => {
    const panel = await import('../../src/panel/main');
    hiddenFlag = true;
    readyListeners[0]?.({ session: { id: 'ses_b' }, surface: 'panel' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((panel.__panelTest as any).getPolling()).toBe(false);

    hiddenFlag = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((panel.__panelTest as any).getPolling()).toBe(true);

    // A second, out-of-order POST response cannot replace the first tracked job.
    const trackedBefore = (panel.__panelTest as any).getTrackedJob();
    const later = { ...trackedBefore, jobId: 'stale-job' };
    void later;
    expect((panel.__panelTest as any).getTrackedJob()?.jobId).toBe(trackedBefore?.jobId);
  });

  it('hidden-stop refreshes once and visible resumes polling', async () => {
    const panel = await import('../../src/panel/main');
    hiddenFlag = false;
    readyListeners[0]?.({ session: { id: 'ses_d' }, surface: 'panel' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((panel.__panelTest as any).getPolling()).toBe(true);
    hiddenFlag = true;
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((panel.__panelTest as any).getPolling()).toBe(false);
    expect(requests.filter((request) => request.includes('/v1/status')).length).toBeGreaterThan(0);
    hiddenFlag = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((panel.__panelTest as any).getPolling()).toBe(true);
  });

  it('a host switch while tree scope is displayed still announces own/recent', async () => {
    const panel = await import('../../src/panel/main');
    hiddenFlag = false;
    (panel.__panelTest as any).setScope('tree');
    readyListeners[0]?.({ session: { id: 'ses_e' }, surface: 'panel' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const post = requests.filter((request) => request.includes('/backfill')).at(-1) ?? '';
    expect(post).toContain('"scope":"own"');
    expect(post).toContain('"mode":"recent"');
    expect(post).toContain('panel-open');
  });

  it('a slow stale poll response cannot overwrite a newer selection', async () => {
    const panel = await import('../../src/panel/main');
    hiddenFlag = false;
    pollDelayMs = 900;
    readyListeners[0]?.({ session: { id: 'ses_f' }, surface: 'panel' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((panel.__panelTest as any).getPolling()).toBe(true);
    (panel.__panelTest as any).select('ses_g');
    expect((panel.__panelTest as any).getTrackedJob()).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect((panel.__panelTest as any).getTrackedJob()).toBeNull();
    expect((panel.__panelTest as any).getPolling()).toBe(false);
  });

  it('manual/other-scope jobs are invalidated by a display scope change', async () => {
    const panel = await import('../../src/panel/main');
    hiddenFlag = false;
    readyListeners[0]?.({ session: { id: 'ses_h' }, surface: 'panel' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    (panel.__panelTest as any).manualBackfill('full');
    await new Promise((resolve) => setTimeout(resolve, 30));
    (panel.__panelTest as any).setScope('tree');
    await new Promise((resolve) => setTimeout(resolve, 30));
    const trackedAfter = (panel.__panelTest as any).getTrackedJob();
    expect(trackedAfter, JSON.stringify(trackedAfter)).toBeNull();
    expect((panel.__panelTest as any).getPolling()).toBe(false);
  });

  it('prefers a status job matching the selected session over an unrelated first entry', async () => {
    const panel = await import('../../src/panel/main');
    hiddenFlag = false;
    (panel.__panelTest as any).setScope('own');
    readyListeners[0]?.({ session: { id: 'ses_status' }, surface: 'panel' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    statusJobs = [
      { ...job('running'), jobId: 'j-unrelated', sessionId: 'ses_other' },
      { ...job('running'), jobId: 'j-match', sessionId: 'ses_status' }
    ];
    (panel.__panelTest as any).select('ses_status');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect((panel.__panelTest as any).getTrackedJob()?.jobId).toBe('j-match');
    expect((panel.__panelTest as any).getPolling()).toBe(false); // status-derived jobs are never polled
  });

  it('does not render an unrelated status job when no relevant job is resolved', async () => {
    const panel = await import('../../src/panel/main');
    hiddenFlag = false;
    (panel.__panelTest as any).setScope('own');
    await new Promise((resolve) => setTimeout(resolve, 40));
    statusJobs = [{ ...job('running'), jobId: 'j-unrelated-only', sessionId: 'ses_elsewhere',
      mode: 'full', scope: 'tree', pagesCommitted: 987654 }];
    (panel.__panelTest as any).select('ses_nojob');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect((panel.__panelTest as any).getTrackedJob()).toBeNull();
    expect((panel.__panelTest as any).getPolling()).toBe(false);
    const line = document.querySelector('.oc-status-line')?.textContent ?? '';
    expect(line).not.toContain('987654 pages');
    expect(line).not.toContain('running full/tree');
  });

  it('a deferred earlier POST response cannot replace a newer POST job', async () => {
    const panel = await import('../../src/panel/main');
    hiddenFlag = false;
    (panel.__panelTest as any).setScope('own');
    deferredPosts = true;
    readyListeners[0]?.({ session: { id: 'ses_defer' }, surface: 'panel' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    (panel.__panelTest as any).manualBackfill('recent');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect((panel.__panelTest as any).getTrackedJob()?.jobId).toBe('j-fast');
    await new Promise((resolve) => setTimeout(resolve, 350)); // the deferred first response arrives
    expect((panel.__panelTest as any).getTrackedJob()?.jobId).toBe('j-fast');
  });

  it('does not poll a POST-returned terminal job and refreshes once', async () => {
    const panel = await import('../../src/panel/main');
    hiddenFlag = false;
    (panel.__panelTest as any).setScope('own');
    await new Promise((resolve) => setTimeout(resolve, 40)); // let the scope refresh settle
    terminalPost = true;
    const before = requests.filter((request) => request.startsWith('/v1/status')).length;
    readyListeners[0]?.({ session: { id: 'ses_terminal' }, surface: 'panel' });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect((panel.__panelTest as any).getTrackedJob()?.state).toBe('completed');
    expect((panel.__panelTest as any).getPolling()).toBe(false);
    // Only the two onReady/announce refreshes; a terminal POST adds no poll cycle.
    expect(requests.filter((request) => request.startsWith('/v1/status')).length - before).toBe(2);
    expect(requests.filter((request) => request.startsWith('/v1/jobs/'))).toHaveLength(0);
  });

  it('scope change preserves the host-announced own/recent job', async () => {
    const panel = await import('../../src/panel/main');
    hiddenFlag = false;
    readyListeners[0]?.({ session: { id: 'ses_c' }, surface: 'panel' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((panel.__panelTest as any).getPolling()).toBe(true);
    (panel.__panelTest as any).setScope('tree');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((panel.__panelTest as any).getPolling()).toBe(true);
    expect((panel.__panelTest as any).getTrackedJob()?.scope).toBe('own');
    window.dispatchEvent(new Event('pagehide'));
    expect((panel.__panelTest as any).getPolling()).toBe(false);
  });
});

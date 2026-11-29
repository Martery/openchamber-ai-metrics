import { describe, expect, it } from 'vitest';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { OpenCodeClient } from '../../src/service/opencode';
import { LiveCapture } from '../../src/service/live';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function runStatus(statuses: number[]) {
  let index = 0;
  const server = http.createServer((_req, res) => {
    const status = statuses[Math.min(index++, statuses.length - 1)];
    res.writeHead(status, { 'Content-Type': 'text/event-stream' });
    res.end('');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const dir = mkdtempSync(join(tmpdir(), 'oc-sse-status-'));
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  const source = new SourceState(store);
  const client = new OpenCodeClient(base, 't');
  const states: string[] = [];
  const live = new LiveCapture(client, store, source, {
    onSessionChanged: () => {}, onReconcile: () => {},
    onCaptureState: (state) => states.push(state),
    onPermissionRequired: (state) => states.push(state)
  });
  try {
    live.start();
    await wait(200);
    return { states, live, source, requests: index };
  } finally {
    live.stop();
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('real SSE status handling', () => {
  for (const status of [404, 405, 501]) {
    it(`SSE ${status} enters history_only with no stream`, async () => {
      const result = await runStatus([status]);
      try {
        expect(result.states).toContain('history_only');
        expect((result.live as any).streamReady).toBe(false);
        expect(result.live.captureMode).toBe('history_only');
      } finally { result.live.stop(); }
    });
  }

  it('400 fallback followed by 404 still enters history_only', async () => {
    const result = await runStatus([400, 404]);
    try {
      expect(result.states).toContain('history_only');
      expect(result.requests).toBeGreaterThanOrEqual(2); // fallback attempted
      expect((result.live as any).streamReady).toBe(false);
    } finally { result.live.stop(); }
  });

  it('401 blocks reads and reports permission_required without history_only', async () => {
    const result = await runStatus([401]);
    try {
      expect(result.states).toContain('permission_required');
      expect(result.states).not.toContain('history_only');
      expect(result.source.readBlocked).toBe(true);
    } finally { result.live.stop(); }
  });
});

import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { OpenCodeClient } from '../../src/service/opencode';
import { LiveCapture } from '../../src/service/live';
import type { StepMetrics } from '../../src/shared/contracts';

let server: http.Server | null = null;
afterAll(() => { server?.close(); vi.unstubAllGlobals(); });

const step: StepMetrics = {
  messageId: 'msg_keep', sessionId: 'ses_root', turnId: null, agent: 'build',
  providerId: 'opencode', modelId: 'm', modelVariant: null,
  timing: { created: 1000, firstToken: 1050, streamed: 1200, completed: 1300 },
  tokens: { input: 100, output: 40, reasoning: 10, cacheRead: 30, cacheWrite: 10 },
  costUsd: 0.01, costSource: 'assistant_message', costKind: 'reported_or_estimated',
  finish: 'stop', errorType: null, errorStatus: null, fieldHash: 'keep'
};

function seed(store: Store, source: SourceState) {
  const base = { projectId: 'p', createdAt: 1, activityAt: 1000, archived: 0, deleted: 0, historyState: 'recent', indexedCount: 0, oldestIndexedAt: null, newestIndexedAt: null, costUsd: null, input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, observedAt: null };
  store.upsertSession(source.sourceId, { ...base, sessionId: 'ses_root', parentId: null }, 1, 1);
  store.upsertSession(source.sourceId, { ...base, sessionId: 'ses_child', parentId: 'ses_root' }, 1, 1);
  store.upsertSession(source.sourceId, { ...base, sessionId: 'ses_other', parentId: null }, 1, 1);
  store.upsertStep(source.sourceId, step, [], 1);
}

describe('live session lifecycle events', () => {
  it('handles create/archive/unarchive and root-delete tombstoning without losing metrics', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-lifecycle-'));
    const store = new Store(dir);
    const source = new SourceState(store);
    store.setMeta('source_id', source.sourceId);
    seed(store, source);

    server = http.createServer((req, res) => {
      const id = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname.split('/').pop() ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id, projectID: 'p', time: { created: 1, updated: 999999 } }));
    });
    const activeServer = server;
    await new Promise<void>((resolve) => activeServer.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(activeServer.address() as { port: number }).port}`;
    const client = new OpenCodeClient(base, 'token');
    const globalRevisionBefore = store.aggregateVersion('global');
    const changed: string[] = [];
    const live = new LiveCapture(client, store, source, {
      onSessionChanged: (id) => changed.push(id), onReconcile: () => {}
    }, { inactivityMs: 5000, maxTransferBytes: 1_000_000 });

    const realFetch = globalThis.fetch;
    const encoder = new TextEncoder();
    const frames = [
      'event: server.connected\ndata: {}\n\n',
      'event: session.created\ndata: {"sessionID":"ses_new"}\n\n',
      'event: session.archived\ndata: {"sessionID":"ses_other"}\n\n',
      'event: session.unarchived\ndata: {"sessionID":"ses_other"}\n\n',
      'event: session.deleted\ndata: {"sessionID":"ses_root"}\n\n'
    ].join('');
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/event')) {
        return {
          ok: true,
          body: new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(encoder.encode(frames)); }
          })
        } as unknown as Response;
      }
      return realFetch(input, init);
    });

    live.start();
    await new Promise((resolve) => setTimeout(resolve, 700));
    live.stop();

    expect(store.sessionSnapshot('ses_new')).not.toBeNull();
    expect(store.sessionSnapshot('ses_other')?.archived).toBe(0);
    expect(store.sessionSnapshot('ses_root')?.deleted).toBe(1);
    expect(store.sessionSnapshot('ses_child')?.deleted).toBe(1); // descendant tombstoned
    expect(store.hasStep(source.sourceId, 'ses_root', 'msg_keep')).toBe(true); // metrics retained
    expect(changed).toContain('ses_child');
    expect(store.aggregateVersion('global')).toBeGreaterThan(globalRevisionBefore); // cursors invalidated
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }, 15000);

  it('ignores a delete event whose generation became stale before handling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-stale-delete-'));
    const store = new Store(dir);
    const source = new SourceState(store);
    seed(store, source);
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    const activeServer = server;
    await new Promise<void>((resolve) => activeServer.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(activeServer.address() as { port: number }).port}`;
    const client = new OpenCodeClient(base, 'token');
    const live = new LiveCapture(client, store, source,
      { onSessionChanged: () => {}, onReconcile: () => {} },
      { inactivityMs: 5000, maxTransferBytes: 1_000_000 });

    const realFetch = globalThis.fetch;
    const encoder = new TextEncoder();
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!url.includes('/api/event')) return realFetch(input, init);
      return {
        ok: true,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: server.connected\ndata: {}\n\n'));
            setTimeout(() => source.bump(), 60);
            setTimeout(() => controller.enqueue(encoder.encode('event: session.deleted\ndata: {"sessionID":"ses_root"}\n\n')), 90);
          }
        })
      } as unknown as Response;
    });

    live.start();
    await new Promise((resolve) => setTimeout(resolve, 500));
    live.stop();

    expect(store.sessionSnapshot('ses_root')?.deleted).toBe(0);
    expect(store.sessionSnapshot('ses_child')?.deleted).toBe(0);
    expect(store.hasStep(source.sourceId, 'ses_root', 'msg_keep')).toBe(true);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }, 15000);
});

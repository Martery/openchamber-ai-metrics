import { describe, expect, it } from 'vitest';
import { resolveSourceAndResync, resolveWithBackoff, ignoreCaptureState, type ResolutionContext } from '../../src/service/source-resolution';
import { LiveCapture } from '../../src/service/live';
import { Store } from '../../src/service/store';
import { SourceState } from '../../src/service/source';
import { OpenCodeError } from '../../src/service/opencode';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'oc-readiness-'));
  const store = new Store(dir);
  store.setMeta('source_id', 'src');
  const source = new SourceState(store);
  const client: any = { baseUrl: 'http://127.0.0.1:1', token: 't', acquireSlot: async () => () => {},
    get: async () => ({ data: [{ id: 'ses_a', projectID: 'p', time: { created: 1, updated: 2 } }], cursor: { next: null } }) };
  const states: string[] = [];
  const live = new LiveCapture(client, store, source, {
    onSessionChanged: () => {}, onReconcile: () => {}, onCaptureState: (s) => states.push(s)
  });
  const ctx: ResolutionContext = {
    client, store, source, live,
    backfill: { cancelAll: () => 0 } as any,
    reconcile: { stop: () => {} } as any,
    setCaptureState: (state) => states.push(state)
  };
  return { dir, store, source, client, live, ctx, states };
}

describe('shared resolution and exact readiness', () => {
  it('sets sourceResolutionGeneration only after current-generation resolution and reaches live without a final step', async () => {
    const h = harness();
    try {
      (h.live as any).running = false; // harness has no real SSE transport
      const outcome = await resolveSourceAndResync(h.ctx);
      expect(outcome).toMatchObject({ ok: true });
      expect((h.live as any).sourceResolutionGeneration).toBe(h.source.capture());
      (h.live as any).running = true; // avoid the fake SSE transport changing generation
      (h.live as any).streamReady = true;
      h.live.completeInitialResync();
      expect(h.live.readyForLive).toBe(true);
      expect(h.states).toContain('live');
    } finally { h.live.stop(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('permission and unsupported-route failures are classified, not source_failure', async () => {
    const h = harness();
    try {
      h.client.get = async () => { throw new OpenCodeError('PERMISSION_REQUIRED', 401); };
      const denied = await resolveSourceAndResync(h.ctx);
      expect(denied).toEqual({ ok: false, kind: 'permission' });
      expect(h.states).toContain('permission_required');
      expect((h.live as any).sourceResolutionGeneration).toBeNull();
    } finally { h.live.stop(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }

    const h2 = harness();
    try {
      h2.client.get = async () => { throw new OpenCodeError('NOT_FOUND', 404); };
      const unsupported = await resolveSourceAndResync(h2.ctx);
      expect(unsupported).toEqual({ ok: false, kind: 'unsupported' });
      expect(h2.states).toContain('history_only');
    } finally { h2.live.stop(); h2.store.close(); rmSync(h2.dir, { recursive: true, force: true }); }
  });

  it('transient source failures return source_failure without claiming live or history_only', async () => {
    const h = harness();
    try {
      h.client.get = async () => { throw new OpenCodeError('SOURCE_UNAVAILABLE', 503); };
      const outcome = await resolveSourceAndResync(h.ctx);
      expect(outcome).toEqual({ ok: false, kind: 'source_failure' });
      expect(h.states).not.toContain('live');
      expect(h.states).not.toContain('history_only');
      expect((h.live as any).sourceResolutionGeneration).toBeNull();
    } finally { h.live.stop(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('404/405/501 degrade to history_only while permission and transient failures do not', async () => {
    for (const status of [404, 405, 501]) {
      const h = harness();
      try {
        h.client.get = async () => { throw new OpenCodeError('NOT_FOUND', status); };
        const outcome = await resolveSourceAndResync(h.ctx);
        expect(outcome).toEqual({ ok: false, kind: 'unsupported' });
        expect(h.states).toContain('history_only');
        expect(h.states).not.toContain('permission_required');
      } finally { h.live.stop(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
    }
    for (const status of [429, 503]) {
      const h = harness();
      try {
        h.client.get = async () => { throw new OpenCodeError('RATE_LIMITED', status); };
        const outcome = await resolveSourceAndResync(h.ctx);
        expect(outcome).toEqual({ ok: false, kind: 'source_failure' });
        expect(h.states).not.toContain('history_only');
      } finally { h.live.stop(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
    }
  });

  it('resolution retries itself with bounded backoff until success', async () => {
    const h = harness();
    try {
      let calls = 0;
      h.client.get = async () => {
        calls += 1;
        if (calls < 3) throw new OpenCodeError('SOURCE_UNAVAILABLE', 503);
        return { data: [{ id: 'ses_a', projectID: 'p', time: { created: 1, updated: 2 } }], cursor: { next: null } };
      };
      const result = await resolveWithBackoff(h.ctx, [1, 1]);
      expect(result.outcome.ok).toBe(true);
      expect(result.attempts).toBe(3);
      expect((h.live as any).sourceResolutionGeneration).toBe(h.source.capture());
    } finally { h.live.stop(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('resolution exhaustion is followed by a later current-generation recovery', async () => {
    const h = harness();
    try {
      h.client.get = async () => { throw new OpenCodeError('SOURCE_UNAVAILABLE', 503); };
      const exhausted = await resolveWithBackoff(h.ctx, []);
      expect(exhausted.outcome).toEqual({ ok: false, kind: 'source_failure' });
      expect(exhausted.attempts).toBe(1);
      // Reconnect backoff can retry until resolution succeeds.
      h.client.get = async () => ({ data: [{ id: 'ses_a', projectID: 'p', time: { created: 1, updated: 2 } }], cursor: { next: null } });
      const recovered = await resolveWithBackoff(h.ctx, []);
      expect(recovered.outcome.ok).toBe(true);
      expect((h.live as any).sourceResolutionGeneration).toBe(h.source.capture());
    } finally { h.live.stop(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('sticky source_failure ignores catching_up/live but allows resolution progress', () => {
    expect(ignoreCaptureState('source_failure', 'reconnecting')).toBe(true);
    expect(ignoreCaptureState('source_failure', 'catching_up', true)).toBe(true);
    expect(ignoreCaptureState('source_failure', 'live', true)).toBe(true);
    expect(ignoreCaptureState('source_failure', 'resolving_source', true)).toBe(false);
    expect(ignoreCaptureState('source_failure', 'history_only', true)).toBe(false);
    expect(ignoreCaptureState('source_failure', 'permission_required', true)).toBe(false);
    expect(ignoreCaptureState('catching_up', 'reconnecting', false)).toBe(false);
  });

  it('streamReady cannot bypass unresolved source identity', () => {
    const h = harness();
    try {
      (h.live as any).running = true;
      (h.live as any).streamReady = true;
      (h.live as any).resyncComplete = true;
      (h.live as any).sourceResolutionGeneration = null;
      expect(h.live.readyForLive).toBe(false);
      (h.live as any).sourceResolutionGeneration = h.source.capture() - 1;
      expect(h.live.readyForLive).toBe(false);
      (h.live as any).sourceResolutionGeneration = h.source.capture();
      expect(h.live.readyForLive).toBe(true);
    } finally { h.live.stop(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('clear resets historyOnly/filter/stream state and reconnect failure stays non-live', async () => {
    const h = harness();
    try {
      (h.live as any).running = true;
      (h.live as any).filterTypes = ['session.idle'];
      (h.live as any).streamReady = true;
      (h.live as any).resyncComplete = true;
      let resolveOk = false;
      (h.live as any).hooks.onReconnectResolve = async () => { resolveOk = false; return resolveOk; };
      await (h.live as any).recoverFromGap();
      expect(h.live.readyForLive).toBe(false);
      expect(h.states).toContain('reconnecting');
      h.live.stop();
      (h.live as any).historyOnly = true;
      h.live.resetAfterClear();
      expect((h.live as any).historyOnly).toBe(false);
      expect((h.live as any).streamReady).toBe(false);
      expect((h.live as any).resyncComplete).toBe(false);
      expect((h.live as any).sourceResolutionGeneration).toBeNull();
    } finally { h.live.stop(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });

  it('only resync owners may clear resync state', () => {
    const h = harness();
    try {
      (h.live as any).resyncRequired.add('ses_a');
      (h.live as any).resyncComplete = true;
      (h.live as any).streamReady = true;
      h.live.setSourceResolutionGeneration(h.source.capture());
      expect(h.live.readyForLive).toBe(false); // resyncRequired still set
      (h.live as any).onSessionChanged?.('ses_a');
      expect(h.live.readyForLive).toBe(false); // ordinary commit does not clear resync state
    } finally { h.live.stop(); h.store.close(); rmSync(h.dir, { recursive: true, force: true }); }
  });
});

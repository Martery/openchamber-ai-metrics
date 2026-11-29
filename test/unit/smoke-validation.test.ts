import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import http from 'node:http';
import { writeFileSync, readFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = async (env: Record<string, string>) => {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['scripts/smoke-real-host.mjs'], {
      cwd: process.cwd(), env: { ...process.env, ...env }, encoding: 'utf8'
    });
    return { code: 0, text: `${stdout}${stderr}` };
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string };
    return { code: e.code, text: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
};

function isolatedEvidence(dir: string, base: string) {
  const profileDir = join(dir, 'profile');
  const dataDir = join(dir, 'data');
  mkdirSync(profileDir);
  mkdirSync(dataDir);
  writeFileSync(join(profileDir, 'marker'), 'isolated');
  writeFileSync(join(dataDir, 'marker'), 'isolated');
  const launch = join(dir, 'launch.json');
  const onready = join(dir, 'onready.json');
  writeFileSync(launch, JSON.stringify({ isolated: true, profileDir, serviceDataDir: dataDir,
    serviceUrl: base, hostVersion: '2.8', fresh: true, startedAt: Date.now() }));
  writeFileSync(onready, JSON.stringify({ onReady: true, sessionId: 'ses_1' }));
  return {
    OPENCHAMBER_REAL_SERVICE_URL: base,
    OPENCHAMBER_REAL_SERVICE_TOKEN: 'secret-token-should-not-leak',
    OPENCHAMBER_REAL_SESSION_ID: 'ses_1',
    OPENCHAMBER_REAL_HOST_VERSION: '2.8',
    OPENCHAMBER_REAL_PROFILE_DIR: profileDir,
    OPENCHAMBER_REAL_SERVICE_DATA_DIR: dataDir,
    OPENCHAMBER_REAL_LAUNCH_EVIDENCE: launch,
    OPENCHAMBER_REAL_ONREADY_EVIDENCE: onready
  };
}

describe('isolated real-host smoke validation', () => {
  it('fails closed when required inputs are absent', async () => {
    const result = await run({});
    expect(result.code).toBe(2);
    expect(result.text).toContain('SMOKE BLOCKED');
  });

  it('positive validation: an operator-provisioned isolated host produces SMOKE PASS', async () => {
    const job = { jobId: 'j1', sessionId: 'ses_1', scope: 'own', mode: 'recent', trigger: 'panel-open',
      state: 'completed', currentSession: null, pagesCommitted: 1, sessionsTotal: 1, sessionsCompleted: 1,
      errorClass: null, startedAt: 1, finishedAt: 2, updatedAt: 3 };
    const server = http.createServer((req, res) => {
      req.resume();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (req.method === 'POST' && url.pathname.endsWith('/backfill')) return json({ ok: true, data: { jobId: 'j1', resumed: false, job } }, 202);
      if (url.pathname === '/v1/status') return json({ ok: true, data: { localReady: true } });
      if (url.pathname === '/v1/sessions') return json({ ok: true, data: { items: [{ sessionId: 'ses_1', isCurrent: true }], nextCursor: null, overflowCount: 0 } });
      if (url.pathname === '/v1/jobs/j1') return json({ ok: true, data: job });
      if (url.pathname === '/v1/session/ses_1') return json({ ok: true, data: {
        indexedSteps: 3,
        totalTokens: { value: 0, coverage: { known: 1, total: 1, complete: true } },
        sessionRecordedCost: { value: 0, coverage: { known: 1, total: 1, complete: true } }
      } });
      if (url.pathname === '/v1/session/ses_1/steps') return json({ ok: true, data: { items: [{ status: 'completed' }], nextCursor: null, overflowCount: 0 } });
      return json({ ok: true, data: null });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const dir = mkdtempSync(join(tmpdir(), 'oc-smoke-positive-'));
    const profileDir = join(dir, 'profile');
    const dataDir = join(dir, 'data');
    mkdirSync(profileDir);
    mkdirSync(dataDir);
    writeFileSync(join(profileDir, 'marker'), 'isolated');
    writeFileSync(join(dataDir, 'marker'), 'isolated');
    const launch = join(dir, 'launch.json');
    const onready = join(dir, 'onready.json');
    writeFileSync(launch, JSON.stringify({ isolated: true, profileDir, serviceDataDir: dataDir,
      serviceUrl: base, hostVersion: '2.8', fresh: true, startedAt: Date.now() }));
    writeFileSync(onready, JSON.stringify({ onReady: true, sessionId: 'ses_1' }));
    try {
      const result = await run({
        OPENCHAMBER_REAL_SERVICE_URL: base, OPENCHAMBER_REAL_SERVICE_TOKEN: 't',
        OPENCHAMBER_REAL_SESSION_ID: 'ses_1', OPENCHAMBER_REAL_HOST_VERSION: '2.8',
        OPENCHAMBER_REAL_PROFILE_DIR: profileDir, OPENCHAMBER_REAL_SERVICE_DATA_DIR: dataDir,
        OPENCHAMBER_REAL_LAUNCH_EVIDENCE: launch, OPENCHAMBER_REAL_ONREADY_EVIDENCE: onready
      });
      expect(result.code, result.text).toBe(0);
      expect(result.text).toContain('SMOKE PASS');
    } finally { server.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects a non-loopback service URL before any request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-smoke-url-'));
    try {
      const result = await run(isolatedEvidence(dir, 'http://example.com:1234'));
      expect(result.code).toBe(2);
      expect(result.text).toContain('loopback');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects URL credentials before any request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-smoke-creds-'));
    try {
      const env = isolatedEvidence(dir, 'http://user:password@127.0.0.1:1234');
      const result = await run(env);
      expect(result.code).toBe(2);
      expect(result.text).toContain('credentials');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects a future startedAt in launch evidence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-smoke-future-'));
    try {
      const env = isolatedEvidence(dir, 'http://127.0.0.1:1');
      const launch = JSON.parse(readFileSync(env.OPENCHAMBER_REAL_LAUNCH_EVIDENCE, 'utf8'));
      launch.startedAt = Date.now() + 60_000;
      writeFileSync(env.OPENCHAMBER_REAL_LAUNCH_EVIDENCE, JSON.stringify(launch));
      const result = await run(env);
      expect(result.code).toBe(2);
      expect(result.text).toContain('fresh run');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not follow a local redirect and never sends the token to it', async () => {
    const redirected: string[] = [];
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/v1/status') {
        res.writeHead(302, { Location: `http://127.0.0.1:${(server.address() as { port: number }).port}/leak` });
        res.end();
        return;
      }
      redirected.push(req.headers.authorization ?? 'none');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: {} }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const dir = mkdtempSync(join(tmpdir(), 'oc-smoke-redirect-'));
    try {
      const result = await run(isolatedEvidence(dir, base));
      expect(result.code, result.text).toBe(1); // static failure, no-follow
      expect(result.text).toContain('SMOKE FAILED');
      expect(result.text).not.toContain('secret-token-should-not-leak');
      expect(redirected).toEqual([]); // redirect target never received a request
    } finally { server.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('requires structured launch and onReady evidence, not path names', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-smoke-evidence-'));
    const launch = join(dir, 'launch.json');
    const onready = join(dir, 'onready.json');
    writeFileSync(launch, JSON.stringify({ isolated: false, profileDir: '/x/isolated', serviceDataDir: '/x/isolated' }));
    writeFileSync(onready, JSON.stringify({ onReady: true, sessionId: 'ses_1' }));
    try {
      const result = await run({
        OPENCHAMBER_REAL_SERVICE_URL: 'http://127.0.0.1:1', OPENCHAMBER_REAL_SERVICE_TOKEN: 't',
        OPENCHAMBER_REAL_SESSION_ID: 'ses_1', OPENCHAMBER_REAL_HOST_VERSION: '2.8',
        OPENCHAMBER_REAL_PROFILE_DIR: '/x/isolated', OPENCHAMBER_REAL_SERVICE_DATA_DIR: '/x/isolated',
        OPENCHAMBER_REAL_LAUNCH_EVIDENCE: launch, OPENCHAMBER_REAL_ONREADY_EVIDENCE: onready
      });
      expect(result.code).toBe(2);
      expect(result.text).toContain('launch evidence does not assert an isolated');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

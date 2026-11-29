import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenCodeClient, OpenCodeError } from '../../src/service/opencode';
import { normalizeModelRef, normalizeMessage } from '../../src/service/schemas';

let server: http.Server;
let base: string;
let maxConcurrent = 0;
let active = 0;

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    setTimeout(() => {
      active -= 1;
      if (_req.url?.startsWith('/api/redirect')) {
        res.writeHead(302, { Location: '/api/session' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    }, 30);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

describe('allowed OpenCode adapter', () => {
  it('rejects unlisted routes without issuing a request', async () => {
    const client = new OpenCodeClient(base, 'token');
    await expect(client.get('/api/agent')).rejects.toMatchObject({ code: 'ROUTE_NOT_ALLOWED' });
    await expect(client.get('/openapi.json')).rejects.toMatchObject({ code: 'ROUTE_NOT_ALLOWED' });
    await expect(client.get('/api/info')).rejects.toMatchObject({ code: 'ROUTE_NOT_ALLOWED' });
  });

  it('refuses non-loopback destinations', () => {
    expect(() => new OpenCodeClient('http://example.com', 'token')).toThrow(OpenCodeError);
  });

  it('caps concurrent upstream reads at two', async () => {
    const client = new OpenCodeClient(base, 'token');
    maxConcurrent = 0;
    await Promise.all(Array.from({ length: 6 }, () => client.get('/api/session?parentID=null&order=desc&limit=100')));
    expect(maxConcurrent).toBeLessThanOrEqual(2);
  });

  it('does not construct redirect or unlisted paths', async () => {
    const client = new OpenCodeClient(base, 'token');
    await expect(client.get('/api/redirect')).rejects.toMatchObject({ code: 'ROUTE_NOT_ALLOWED' });
    await expect(client.get('/api/project')).resolves.toBeDefined();
  });
});

describe('floor schema normalization', () => {
  it('normalizes Model.Ref.id and never reads modelID', () => {
    const ref = normalizeModelRef({ id: 'hy4-flash-free', providerID: 'opencode', variant: 'high', modelID: 'wrong' });
    expect(ref).toEqual({ id: 'hy4-flash-free', providerID: 'opencode', variant: 'high' });
    expect(normalizeModelRef(null)).toBeNull();
  });

  it('normalizes a real-shape assistant message without content retention', () => {
    const message = normalizeMessage({
      id: 'msg_1', type: 'assistant', agent: 'build',
      model: { id: 'hy4-flash-free', providerID: 'opencode', variant: 'high' },
      cost: 0.02, finish: 'stop',
      tokens: { input: 1000, output: 400, reasoning: 100, cache: { read: 300, write: 100 } },
      time: { created: 1000, firstToken: 1500, streamed: 3500, completed: 5000 },
      content: [{ type: 'text', text: 'SECRET-CANARY' }, { type: 'tool', id: 'tool_1', name: 'Bash', time: { created: 3550, ran: 3600, completed: 4200 }, state: { status: 'completed' } }]
    });
    expect(message).not.toBeNull();
    expect(message!.tokens.input).toBe(1000);
    expect(message!.parts).toHaveLength(2);
    expect(JSON.stringify(message)).not.toContain('SECRET-CANARY');
  });
});

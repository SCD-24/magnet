import type { Client } from '@connectrpc/connect';
import type { AgentAdmin, Agents, PolicyGuard, ToolAdmin } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const USER_A = ulid();
const TOKEN = 'good-a';
const BUNDLE_ID = '6a1f7c1e-0000-4000-8000-000000000001';

const guardFns = { listDestinationBundles: vi.fn(), addDestinationBundle: vi.fn() };
let server: HttpServer;

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A }),
      agents: {} as unknown as Client<typeof Agents>,
      pool: {} as unknown as pg.Pool,
      webOrigin: 'https://app.example',
      guard: guardFns as unknown as Client<typeof PolicyGuard>,
      agentAdmin: {} as unknown as Client<typeof AgentAdmin>,
      toolAdmin: {} as unknown as Client<typeof ToolAdmin>,
    }),
  });
});

afterAll(async () => {
  await server.close();
});

beforeEach(() => {
  vi.resetAllMocks();
});

function call(path: string, method: string, body: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /v1/gate/bundles/from-template', () => {
  const path = '/v1/gate/bundles/from-template';
  const created = { id: BUNDLE_ID, name: 'web-reach', hosts: ['github.com'], allowed: false };

  it('creates the template bundle off, for the caller', async () => {
    guardFns.listDestinationBundles.mockResolvedValue({ bundles: [] });
    guardFns.addDestinationBundle.mockResolvedValue(created);
    const res = await call(path, 'POST', { template: 'web-reach' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ name: 'web-reach', allowed: false });
    const req = guardFns.addDestinationBundle.mock.calls[0]?.[0] as {
      userOidcToken: string;
      name: string;
      hosts: string[];
    };
    expect(req.userOidcToken).toBe(TOKEN);
    expect(req.name).toBe('web-reach');
    expect(req.hosts).toHaveLength(10);
    expect(req.hosts).toEqual(expect.arrayContaining(['lnkd.in', 'youtu.be', 'github.com']));
  });

  it('returns the existing bundle on a repeat without adding another', async () => {
    guardFns.listDestinationBundles.mockResolvedValue({ bundles: [{ ...created, allowed: true }] });
    const res = await call(path, 'POST', { template: 'web-reach' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ id: BUNDLE_ID, allowed: true });
    expect(guardFns.addDestinationBundle).not.toHaveBeenCalled();
  });

  it('answers 400 for an unknown template or a bad body, touching nothing', async () => {
    const unknown = await call(path, 'POST', { template: 'nope' });
    expect(unknown.status).toBe(400);
    await expect(unknown.json()).resolves.toMatchObject({ code: 'unknown_template' });
    expect((await call(path, 'POST', { template: 'toString' })).status).toBe(400);
    expect((await call(path, 'POST', {})).status).toBe(400);
    expect(guardFns.listDestinationBundles).not.toHaveBeenCalled();
    expect(guardFns.addDestinationBundle).not.toHaveBeenCalled();
  });

  it('acts only through the caller token, so another user bundle is never seen', async () => {
    const theirs = { ...created, id: '6a1f7c1e-0000-4000-8000-000000000002' };
    guardFns.listDestinationBundles.mockImplementation((r: { userOidcToken: string }) =>
      Promise.resolve({ bundles: r.userOidcToken === 'other' ? [theirs] : [] }),
    );
    guardFns.addDestinationBundle.mockResolvedValue(created);
    const res = await call(path, 'POST', { template: 'web-reach' });
    await expect(res.json()).resolves.toMatchObject({ id: BUNDLE_ID });
    expect(guardFns.listDestinationBundles).toHaveBeenCalledWith({ userOidcToken: TOKEN });
  });
});

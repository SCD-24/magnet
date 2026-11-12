import type { Client } from '@connectrpc/connect';
import type { Agents } from '@magnet/guard-proto';
import type { ServerResponse } from 'node:http';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { configSchema, serverBuild } from './config.js';
import { sendMe } from './me.js';

const VERSION = '1.4.0+abc1234';
const BUILT_AT = '2026-11-12T08:30:00Z';
const CALLER = { userId: 'u1', username: 'alice', defaultAgentId: 'a1' };

/** GET /v1/me body for a config parsed from `env`. */
async function meBody(env: Record<string, string>): Promise<Record<string, unknown>> {
  const end = vi.fn();
  const res = { writeHead: vi.fn(), end } as unknown as ServerResponse;
  const deps = {
    pool: {} as pg.Pool,
    agents: {} as Client<typeof Agents>,
    server: serverBuild(configSchema.parse(env)),
  };
  await sendMe(deps, CALLER, res);
  return JSON.parse(end.mock.calls[0]?.[0] as string) as Record<string, unknown>;
}

describe('GET /v1/me server build', () => {
  it('reports version and builtAt when both are set', async () => {
    const body = await meBody({ MAGNET_VERSION: VERSION, MAGNET_BUILT_AT: BUILT_AT });
    expect(body.server).toEqual({ version: VERSION, builtAt: BUILT_AT });
  });

  it.each([
    ['unset', {}],
    ['empty', { MAGNET_BUILT_AT: '' }],
    ['unknown', { MAGNET_BUILT_AT: 'unknown' }],
    ['unparseable', { MAGNET_BUILT_AT: 'not-a-date' }],
  ])('reports version only when builtAt is %s', async (_label, builtAt) => {
    const body = await meBody({ MAGNET_VERSION: VERSION, ...builtAt });
    expect(body.server).toEqual({ version: VERSION });
  });

  it.each([
    ['unset', {}],
    ['empty', { MAGNET_VERSION: '' }],
    ['unknown', { MAGNET_VERSION: 'unknown' }],
  ])('omits server when version is %s', async (_label, version) => {
    const body = await meBody({ ...version, MAGNET_BUILT_AT: BUILT_AT });
    expect(body).not.toHaveProperty('server');
    expect(body).toEqual({
      userId: 'u1',
      username: 'alice',
      defaultAgentId: 'a1',
      modelProvidersReady: null,
      agentBootstrap: 'unavailable',
      isAdmin: false,
    });
  });
});

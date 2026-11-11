/**
 * First-agent bootstrap against real Postgres RLS and the real agent-registry handlers.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it. Covers the concurrent
 * first-load race, no re-create after every agent is gone, cross-user isolation and the retry
 * route.
 */
import { createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { AgentAdmin, Agents, UserDirectory } from '@magnet/guard-proto';
import { createLogger, startGrpcServer, startHttpServer } from '@magnet/service-kit';
import type { GrpcServer, HttpServer } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerAdmin } from '../../../../services/agent-registry/src/admin.js';
import { registerAgents } from '../../../../services/agent-registry/src/agents.js';
import { ensureFirstAgent } from '../../../../services/platform-api/src/agent-bootstrap.js';
import { createRoutes } from '../../../../services/platform-api/src/routes.js';
import { stubVerifier } from '../../../../services/platform-api/src/test-helpers.js';
import { ensureApiTestRole } from './platform-api-roles.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const HTTP_OK = 200;
const RACERS = 8;
const SUFFIX_LEN = 8;

type Caller = 'a' | 'b';

interface MeJson {
  userId: string;
  defaultAgentId: string | null;
  agentBootstrap: string;
}

describe.skipIf(!hasDb)('first-agent bootstrap against Postgres (requires DATABASE_URL)', () => {
  const tag = ulid().slice(-SUFFIX_LEN).toLowerCase();
  const users: Record<Caller, { id: string; username: string }> = {
    a: { id: ulid(), username: `ba${tag}` },
    b: { id: ulid(), username: `bb${tag}` },
  };
  let registryPool: pg.Pool;
  let apiPool: pg.Pool;
  let registry: GrpcServer;
  let platform: HttpServer;
  let agents: Client<typeof Agents>;
  let admin: Client<typeof AgentAdmin>;
  let base: string;

  const call = (method: string, path: string, user: Caller): Promise<Response> =>
    fetch(`${base}${path}`, { method, headers: { authorization: `Bearer good-${user}` } });
  const me = async (user: Caller): Promise<MeJson> =>
    (await (await call('GET', '/v1/me', user)).json()) as MeJson;
  const agentIds = async (user: Caller): Promise<string[]> =>
    (await agents.listAgents({ userId: users[user].id, pageSize: 50, pageToken: '' })).agents.map(
      (a) => a.id,
    );
  const markers = async (user: Caller): Promise<{ agent_id: string | null }[]> =>
    (
      await withUserContext(apiPool, users[user].id, (c) =>
        c.query<{ agent_id: string | null }>(
          'SELECT agent_id FROM runtime.agent_bootstrap WHERE user_id = $1',
          [users[user].id],
        ),
      )
    ).rows;
  const deps = () => ({ pool: apiPool, agents, agentAdmin: admin });

  beforeAll(async () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    registryPool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    registryPool.on('connect', (c) => void c.query('SET ROLE registry_service'));
    const apiRole = await ensureApiTestRole(process.env.DATABASE_URL as string);
    apiPool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    apiPool.on('connect', (c) => void c.query(`SET ROLE ${apiRole}`));
    const logger = createLogger('test', 'silent');
    registry = await startGrpcServer({
      service: 'agent-registry-test',
      port: 0,
      host: '127.0.0.1',
      logger,
      routes: (r) => {
        registerAgents(r, registryPool);
        registerAdmin(r, registryPool);
      },
    });
    const transport = createGrpcTransport({ baseUrl: `http://127.0.0.1:${registry.port}` });
    agents = createClient(Agents, transport);
    admin = createClient(AgentAdmin, transport);
    const byUser = new Map(Object.values(users).map((u) => [u.id, u]));
    const userDirectory = {
      ensureUser: async (req: { subject: string }) => {
        const u = users[req.subject as Caller];
        const row = await withUserContext(registryPool, u.id, (c) =>
          c.query<{ default_agent_id: string | null }>(
            'SELECT default_agent_id FROM registry."user" WHERE id = $1',
            [u.id],
          ),
        );
        return {
          userId: u.id,
          username: byUser.get(u.id)?.username ?? '',
          defaultAgentId: row.rows[0]?.default_agent_id ?? '',
          status: 'approved',
        };
      },
    } as unknown as Client<typeof UserDirectory>;
    platform = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger,
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory,
        agents,
        agentAdmin: admin,
        pool: apiPool,
        webOrigin: 'https://app.example',
      }),
    });
    base = `http://127.0.0.1:${platform.port}`;
    for (const u of Object.values(users)) {
      await withUserContext(registryPool, u.id, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u.id, u.username]),
      );
    }
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await platform?.close();
    await registry?.close();
    await Promise.all([registryPool?.end(), apiPool?.end()]);
  });

  // No cleanup: agent_definition rows are undeletable (0011); handles are unique per run.

  it('parallel first loads create exactly one Assistant, set as the default', async () => {
    const results = await Promise.all(Array.from({ length: RACERS }, () => me('a')));
    const created = results.filter((r) => r.agentBootstrap === 'created');
    expect(created).toHaveLength(1);
    expect(results.every((r) => ['created', 'done'].includes(r.agentBootstrap))).toBe(true);
    const ids = await agentIds('a');
    expect(ids).toHaveLength(1);
    expect(created[0]?.defaultAgentId).toBe(ids[0]);
    const listed = await agents.getAgent({ userId: users.a.id, agentId: ids[0] ?? '' });
    expect(listed.handle).toBe(`@${users.a.username}-agent`);
    expect(await markers('a')).toEqual([{ agent_id: ids[0] }]);
    const next = await me('a');
    expect(next).toMatchObject({ agentBootstrap: 'done', defaultAgentId: ids[0] });
  });

  it('the first agent gets the default tools in its spec, grants and getAgent', async () => {
    await me('a');
    const agentId = (await agentIds('a'))[0] ?? '';
    expect(agentId).not.toBe('');
    const spec = await withUserContext(registryPool, users.a.id, (c) =>
      c.query<{ tools: unknown }>(
        "SELECT spec->'tools' AS tools FROM registry.agent_definition WHERE agent_id = $1 AND version = 1",
        [agentId],
      ),
    );
    expect(spec.rows[0]?.tools).toEqual(DEFAULT_AGENT_TOOLS);
    const grants = await withUserContext(registryPool, users.a.id, (c) =>
      c.query<{ tool_id: string; mode: string }>(
        'SELECT tool_id, mode FROM policy."grant" WHERE agent_id = $1 ORDER BY tool_id',
        [agentId],
      ),
    );
    expect(grants.rows).toEqual(
      expect.arrayContaining([
        { tool_id: 'files', mode: 'allow' },
        { tool_id: 'web_fetch', mode: 'allow' },
        { tool_id: 'web_search', mode: 'allow' },
      ]),
    );
    const got = await agents.getAgent({ userId: users.a.id, agentId });
    expect(got.tools).toMatchObject(
      DEFAULT_AGENT_TOOLS.map((t) => ({
        toolId: t.tool_id,
        version: t.version,
        actions: [...t.actions],
      })),
    );
  });

  it('does not create another agent after every agent is gone', async () => {
    const gone = {
      ...agents,
      listAgents: () => Promise.resolve({ agents: [], nextPageToken: '' }),
    };
    const out = await ensureFirstAgent(
      { ...deps(), agents: gone as unknown as typeof agents },
      { userId: users.a.id, username: users.a.username },
    );
    expect(out).toEqual({ status: 'done', agentId: null });
    expect(await agentIds('a')).toHaveLength(1);
  });

  it('is scoped per user: the other user still gets their own Assistant', async () => {
    expect(await markers('b')).toEqual([]);
    const res = await me('b');
    expect(res.agentBootstrap).toBe('created');
    const idsB = await agentIds('b');
    expect(idsB).toHaveLength(1);
    expect(idsB).not.toContain((await agentIds('a'))[0]);
    // User A cannot read B's marker through RLS.
    const seen = await withUserContext(apiPool, users.a.id, (c) =>
      c.query('SELECT 1 FROM runtime.agent_bootstrap WHERE user_id = $1', [users.b.id]),
    );
    expect(seen.rowCount).toBe(0);
  });

  it('the retry route is idempotent and answers done once bootstrapped', async () => {
    const res = await call('POST', '/v1/agents:bootstrap', 'a');
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toEqual({ status: 'done', agentId: null });
    expect(await agentIds('a')).toHaveLength(1);
  });

  it('a failed create leaves no marker, and the retry route then creates the agent', async () => {
    const fresh = { id: ulid(), username: `bc${tag}` };
    await withUserContext(registryPool, fresh.id, (c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        fresh.id,
        fresh.username,
      ]),
    );
    const broken = { ...admin, createAgent: () => Promise.reject(new Error('registry down')) };
    const failed = await ensureFirstAgent(
      { ...deps(), agentAdmin: broken as unknown as typeof admin },
      { userId: fresh.id, username: fresh.username },
    );
    expect(failed).toEqual({ status: 'failed', agentId: null });
    const marker = await withUserContext(apiPool, fresh.id, (c) =>
      c.query('SELECT 1 FROM runtime.agent_bootstrap WHERE user_id = $1', [fresh.id]),
    );
    expect(marker.rowCount).toBe(0);
    const retried = await ensureFirstAgent(deps(), { userId: fresh.id, username: fresh.username });
    expect(retried.status).toBe('created');
  });

  it('falls back to a numbered handle when <username>-agent is taken', async () => {
    const taker = { id: ulid(), username: `bd${tag}` };
    await withUserContext(registryPool, taker.id, (c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        taker.id,
        taker.username,
      ]),
    );
    await admin.createAgent({
      userId: taker.id,
      handle: `@${taker.username}-agent`,
      specJson: new TextEncoder().encode(
        JSON.stringify({ name: 'x', instructions: 'x', tools: [] }),
      ),
    });
    const second = { id: ulid(), username: taker.username };
    await withUserContext(registryPool, second.id, (c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        second.id,
        `${taker.username}x`,
      ]),
    );
    const out = await ensureFirstAgent(deps(), { userId: second.id, username: second.username });
    expect(out.status).toBe('created');
    const got = await agents.getAgent({ userId: second.id, agentId: out.agentId ?? '' });
    expect(got.handle).toBe(`@${taker.username}-agent-2`);
  });
});

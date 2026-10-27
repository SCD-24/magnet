/**
 * Cross-user isolation of the agent model endpoints against real Postgres RLS.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it. It runs in the DB CI
 * job (issue #15). platform-api routes are wired to the real agent-registry handlers, so a
 * dropped `tenant_isolation` policy on registry.agent / registry.agent_definition fails here.
 */
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { withUserContext } from '@magnet/db';
import { AgentAdmin, Agents, ModelResolveStatus, ModelSource } from '@magnet/guard-proto';
import type { ModelGateway } from '@magnet/guard-proto';
import { createLogger, startGrpcServer, startHttpServer } from '@magnet/service-kit';
import type { GrpcServer, HttpServer } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAdmin } from '../../../../services/agent-registry/src/admin.js';
import { registerAgents } from '../../../../services/agent-registry/src/agents.js';
import { createRoutes } from '../../../../services/platform-api/src/routes.js';
import { stubDirectory, stubVerifier } from '../../../../services/platform-api/src/test-helpers.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const USER_A = ulid();
const USER_B = ulid();
const PRIVATE_MODEL = 'a-private-model';
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HANDLE_SUFFIX_LEN = 10;
const resolveModel = vi.fn();
const listModels = vi.fn();
const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

interface RoleRow {
  current_user: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
}

type Caller = 'a' | 'b';

interface AgentJson {
  model_provider: string | null;
  model_id: string | null;
  version: number | null;
}

describe.skipIf(!hasDb)('cross-user agent model isolation (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  let registry: GrpcServer;
  let platform: HttpServer;
  let admin: Client<typeof AgentAdmin>;
  let base: string;
  let agentA: string;

  const http = (method: string, path: string, user: Caller, body?: unknown): Promise<Response> =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const putModel = (id: string, user: Caller, model: object): Promise<Response> =>
    http('PUT', `/v1/agents/${id}/model`, user, model);

  /** Everything the registry stores about A's agent, read as A. */
  const snapshotA = (): Promise<unknown> =>
    withUserContext(pool, USER_A, async (c) => {
      const agent = await c.query(
        'SELECT active_definition_version, status, handle FROM registry.agent WHERE id = $1',
        [agentA],
      );
      const defs = await c.query(
        'SELECT version, spec FROM registry.agent_definition WHERE agent_id = $1 ORDER BY version',
        [agentA],
      );
      const deploys = await c.query(
        'SELECT count(*)::int AS n FROM registry.deployment WHERE agent_id = $1',
        [agentA],
      );
      return { agent: agent.rows, defs: defs.rows, deploys: deploys.rows };
    });

  const errOf = async (p: Promise<unknown>): Promise<ConnectError> =>
    ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e));

  beforeAll(async () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    // Pin every connection to the non-bypass service role so RLS binds even when the
    // migrator role used by CI is a superuser.
    pool.on('connect', (c) => {
      void c.query('SET ROLE registry_service');
    });
    const logger = createLogger('test', 'silent');
    registry = await startGrpcServer({
      service: 'agent-registry-test',
      port: 0,
      host: '127.0.0.1',
      logger,
      routes: (r) => {
        registerAgents(r, pool);
        registerAdmin(r, pool);
      },
    });
    const transport = createGrpcTransport({ baseUrl: `http://127.0.0.1:${registry.port}` });
    const agents = createClient(Agents, transport);
    admin = createClient(AgentAdmin, transport);
    platform = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger,
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
        agents,
        agentAdmin: admin,
        models: { listModels, resolveModel } as unknown as Client<typeof ModelGateway>,
        pool,
        webOrigin: 'https://app.example',
      }),
    });
    base = `http://127.0.0.1:${platform.port}`;
    for (const u of [USER_A, USER_B]) {
      await withUserContext(pool, u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          u,
          `u${u.toLowerCase()}`,
        ]),
      );
    }
    // No cleanup: agent_definition rows are undeletable (0011); ids are unique per run.
    const created = await admin.createAgent({
      userId: USER_A,
      handle: `@t${ulid().slice(-HANDLE_SUFFIX_LEN).toLowerCase()}`,
      specJson: bytes({
        name: 'a',
        instructions: 'x',
        model: { provider: 'anthropic', id: PRIVATE_MODEL },
        tools: [],
      }),
    });
    agentA = created.id;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await platform?.close();
    await registry?.close();
    await pool?.end();
  });

  beforeEach(() => {
    listModels.mockReset();
    listModels.mockResolvedValue({
      models: [
        { provider: 'anthropic', model: PRIVATE_MODEL },
        { provider: 'openai', model: 'gpt-x' },
      ],
      degraded: false,
    });
    resolveModel.mockReset();
    resolveModel.mockImplementation((r: { provider: string; model: string }) => ({
      provider: r.provider,
      model: r.model,
      source: ModelSource.AGENT_OVERRIDE,
      status: ModelResolveStatus.OK,
    }));
  });

  it('enforces RLS for the test role', async () => {
    const role = await pool.query<RoleRow>(
      'SELECT current_user, r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user',
    );
    expect(role.rows).toEqual([
      { current_user: 'registry_service', rolsuper: false, rolbypassrls: false },
    ]);
    const tables = await pool.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'registry' AND c.relname IN ('agent', 'agent_definition')
        ORDER BY c.relname`,
    );
    expect(tables.rows).toEqual([
      { relname: 'agent', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'agent_definition', relrowsecurity: true, relforcerowsecurity: true },
    ]);
    const policies = await pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_policies
        WHERE schemaname = 'registry' AND policyname = 'tenant_isolation'`,
    );
    const names = policies.rows.map((r) => r.tablename);
    expect(names).toContain('agent');
    expect(names).toContain('agent_definition');
  });

  it('owner can read and re-save their own model', async () => {
    const got = await http('GET', `/v1/agents/${agentA}`, 'a');
    expect(got.status).toBe(HTTP_OK);
    expect(await got.json()).toMatchObject({
      model_provider: 'anthropic',
      model_id: PRIVATE_MODEL,
      version: 1,
      effective_model: {
        provider: 'anthropic',
        model: PRIVATE_MODEL,
        source: 'agent',
        status: 'ok',
      },
    });
    expect(resolveModel.mock.calls.map((c) => (c[0] as { userId: string }).userId)).toEqual([
      USER_A,
    ]);
    const saved = await putModel(agentA, 'a', {
      provider: 'anthropic',
      model: PRIVATE_MODEL,
      expected_version: 1,
    });
    expect(saved.status).toBe(HTTP_OK);
  });

  it('user B GET of another user agent is 404', async () => {
    const before = await snapshotA();
    const res = await http('GET', `/v1/agents/${agentA}`, 'b');
    const text = await res.text();
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(text).not.toContain(PRIVATE_MODEL);
    expect(text).not.toContain('effective_model');
    expect(resolveModel).not.toHaveBeenCalled();
    const missing = await http('GET', `/v1/agents/${ulid()}`, 'b');
    expect(missing.status).toBe(res.status);
    expect(await missing.text()).toBe(text);
    expect(resolveModel).not.toHaveBeenCalled();
    expect(await snapshotA()).toEqual(before);
  });

  it('user B PUT of another user agent model is 404 and changes nothing', async () => {
    const before = await snapshotA();
    const attempt = { provider: 'openai', model: 'gpt-x', expected_version: 1 };
    const res = await putModel(agentA, 'b', attempt);
    const text = await res.text();
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(text).not.toContain(PRIVATE_MODEL);
    const missing = await putModel(ulid(), 'b', attempt);
    expect(missing.status).toBe(HTTP_NOT_FOUND);
    expect(text).toBe(await missing.text());
    expect(await snapshotA()).toEqual(before);
    const after = await http('GET', `/v1/agents/${agentA}`, 'a');
    const json = (await after.json()) as AgentJson;
    expect(json).toMatchObject({
      model_provider: 'anthropic',
      model_id: PRIVATE_MODEL,
      version: 1,
    });
  });

  // The HTTP GET path also filters `owner_id` in SQL (agents.ts `one`), so only AgentAdmin
  // (loadAgent has no owner filter) depends on the tenant_isolation policy alone.
  it('registry RLS alone denies B (AgentAdmin has no owner filter)', async () => {
    const before = await snapshotA();
    const get = await errOf(admin.getAgent({ userId: USER_B, agentId: agentA }));
    expect(get.code).toBe(Code.NotFound);
    const set = await errOf(
      admin.setAgentModel({
        userId: USER_B,
        agentId: agentA,
        provider: 'openai',
        model: 'gpt-x',
        expectedVersion: 1,
      }),
    );
    expect(set.code).toBe(Code.NotFound);
    const profile = await errOf(
      admin.updateAgentProfile({
        userId: USER_B,
        agentId: agentA,
        expectedVersion: 1,
        name: 'hijacked',
      }),
    );
    expect(profile.code).toBe(Code.NotFound);
    expect(await snapshotA()).toEqual(before);
  });

  it('user B PATCH of another user agent is 404 and changes nothing', async () => {
    const before = await snapshotA();
    const attempt = { expected_version: 1, title: 'hijacked', instructions: 'pwned' };
    const res = await http('PATCH', `/v1/agents/${agentA}`, 'b', attempt);
    const text = await res.text();
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(text).not.toContain(PRIVATE_MODEL);
    const missing = await http('PATCH', `/v1/agents/${ulid()}`, 'b', attempt);
    expect(missing.status).toBe(HTTP_NOT_FOUND);
    expect(await missing.text()).toBe(text);
    expect(await snapshotA()).toEqual(before);
  });

  it('owner PATCH changes the profile, keeps the pinned model and bumps the version', async () => {
    const res = await http('PATCH', `/v1/agents/${agentA}`, 'a', {
      expected_version: 1,
      title: 'Renamed',
      description: 'now described',
      instructions: 'new instructions',
    });
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toMatchObject({
      id: agentA,
      title: 'Renamed',
      description: 'now described',
      instructions: 'new instructions',
      model_provider: 'anthropic',
      model_id: PRIVATE_MODEL,
      version: 2,
    });
    const stale = await http('PATCH', `/v1/agents/${agentA}`, 'a', {
      expected_version: 1,
      title: 'Again',
    });
    expect(stale.status).toBe(HTTP_CONFLICT);
    expect(await stale.json()).toMatchObject({
      code: 'version_conflict',
      agent: { title: 'Renamed', version: 2 },
    });
    const got = await http('GET', `/v1/agents/${agentA}`, 'a');
    expect(await got.json()).toMatchObject({ title: 'Renamed', version: 2 });
  });
});

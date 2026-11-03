/**
 * POST /v1/agents against real Postgres RLS and the real agent-registry handlers.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it. It runs in the DB CI
 * job. Covers handle-claim races, reserved (renamed-away) handles, Idempotency-Key replay and
 * cross-user isolation of the created agent.
 */
import { createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { withUserContext } from '@magnet/db';
import { AgentAdmin, Agents } from '@magnet/guard-proto';
import { createLogger, startGrpcServer, startHttpServer } from '@magnet/service-kit';
import type { GrpcServer, HttpServer } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerAdmin } from '../../../../services/agent-registry/src/admin.js';
import { registerAgents } from '../../../../services/agent-registry/src/agents.js';
import { createRoutes } from '../../../../services/platform-api/src/routes.js';
import { stubDirectory, stubVerifier } from '../../../../services/platform-api/src/test-helpers.js';
import { ensureApiTestRole } from './platform-api-roles.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const USER_A = ulid();
const USER_B = ulid();
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HANDLE_SUFFIX_LEN = 10;
const RACERS = 5;

type Caller = 'a' | 'b';

interface AgentJson {
  id: string;
  handle: string;
  status: string;
  version: number | null;
}

/** A fresh, valid bare handle (no `@`), unique per call. */
const freshHandle = (): string => `t${ulid().slice(-HANDLE_SUFFIX_LEN).toLowerCase()}`;

describe.skipIf(!hasDb)('POST /v1/agents against Postgres (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  let apiPool: pg.Pool;
  let registry: GrpcServer;
  let platform: HttpServer;
  let admin: Client<typeof AgentAdmin>;
  let base: string;

  const call = (
    method: string,
    path: string,
    user: Caller,
    opts: { body?: unknown; key?: string } = {},
  ): Promise<Response> =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer good-${user}`,
        'content-type': 'application/json',
        ...(opts.key === undefined ? {} : { 'idempotency-key': opts.key }),
      },
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    });

  const create = (
    user: Caller,
    handle: string,
    over: object = {},
    key?: string,
  ): Promise<Response> =>
    call('POST', '/v1/agents', user, {
      body: { handle, role: 'dev', ...over },
      ...(key === undefined ? {} : { key }),
    });

  /** The registry's stored handle row count for a handle, read without a user scope. */
  const handleRows = async (handle: string): Promise<number> => {
    const r = await pool.query('SELECT 1 FROM registry.handle WHERE handle = $1', [`@${handle}`]);
    return r.rowCount ?? 0;
  };

  beforeAll(async () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    // Pin every connection to the non-bypass service role so RLS binds even when the
    // migrator role used by CI is a superuser.
    pool.on('connect', (c) => {
      void c.query('SET ROLE registry_service');
    });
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
        registerAgents(r, pool);
        registerAdmin(r, pool);
      },
    });
    const transport = createGrpcTransport({ baseUrl: `http://127.0.0.1:${registry.port}` });
    admin = createClient(AgentAdmin, transport);
    platform = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger,
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
        agents: createClient(Agents, transport),
        agentAdmin: admin,
        pool: apiPool,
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
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await platform?.close();
    await registry?.close();
    await Promise.all([pool?.end(), apiPool?.end()]);
  });

  // No cleanup: agent_definition rows are undeletable (0011); handles are unique per run.

  it('creates an agent: 201, Location header, read-back JSON, readable by its owner', async () => {
    const handle = freshHandle();
    const res = await create('a', handle, { title: 'Builder' });
    expect(res.status).toBe(HTTP_CREATED);
    const agent = (await res.json()) as AgentJson;
    expect(agent).toMatchObject({ handle: `@${handle}`, version: 1 });
    expect(res.headers.get('location')).toBe(`/v1/agents/${agent.id}`);
    const got = await call('GET', `/v1/agents/${agent.id}`, 'a');
    expect(got.status).toBe(HTTP_OK);
    expect(((await got.json()) as AgentJson).id).toBe(agent.id);
  });

  it('concurrent creates of one handle yield exactly one 201 and the rest 409', async () => {
    const handle = freshHandle();
    const res = await Promise.all(Array.from({ length: RACERS }, () => create('a', handle)));
    const statuses = res.map((r) => r.status).sort();
    expect(statuses).toEqual([HTTP_CREATED, ...Array<number>(RACERS - 1).fill(HTTP_CONFLICT)]);
    const loser = res.find((r) => r.status === HTTP_CONFLICT);
    expect(((await loser?.json()) as { code: string }).code).toBe('handle_taken');
    expect(await handleRows(handle)).toBe(1);
  });

  it('concurrent creates with one Idempotency-Key yield one 201 and replays (200)', async () => {
    const handle = freshHandle();
    const key = ulid();
    const res = await Promise.all(
      Array.from({ length: RACERS }, () => create('a', handle, {}, key)),
    );
    const statuses = res.map((r) => r.status);
    expect(statuses.filter((s) => s === HTTP_CREATED)).toHaveLength(1);
    for (const s of statuses) expect([HTTP_CREATED, HTTP_OK, HTTP_CONFLICT]).toContain(s);
    const ids = new Set<string>();
    for (const r of res) {
      if (r.status !== HTTP_CONFLICT) ids.add(((await r.json()) as AgentJson).id);
    }
    expect(ids.size).toBe(1);
    expect(await handleRows(handle)).toBe(1);
  });

  it('replays an identical keyed create with 200 and the same agent', async () => {
    const handle = freshHandle();
    const key = ulid();
    const first = await create('a', handle, { title: 'Same' }, key);
    expect(first.status).toBe(HTTP_CREATED);
    const firstAgent = (await first.json()) as AgentJson;
    const replay = await create('a', handle, { title: 'Same' }, key);
    expect(replay.status).toBe(HTTP_OK);
    expect(((await replay.json()) as AgentJson).id).toBe(firstAgent.id);
    expect(replay.headers.get('location')).toBe(`/v1/agents/${firstAgent.id}`);
  });

  it('a keyed create with a different spec, or no key, gets 409 handle_taken', async () => {
    const handle = freshHandle();
    const key = ulid();
    expect((await create('a', handle, {}, key)).status).toBe(HTTP_CREATED);
    const differing = await create('a', handle, { role: 'qa' }, key);
    expect(differing.status).toBe(HTTP_CONFLICT);
    expect(((await differing.json()) as { code: string }).code).toBe('handle_taken');
    expect((await create('a', handle)).status).toBe(HTTP_CONFLICT);
  });

  it("a handle reserved by another user's rename is not claimable (409)", async () => {
    const old = freshHandle();
    const first = await create('a', old);
    expect(first.status).toBe(HTTP_CREATED);
    const agent = (await first.json()) as AgentJson;
    await admin.renameHandle({ userId: USER_A, agentId: agent.id, newHandle: `@${freshHandle()}` });
    const res = await create('b', old);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(((await res.json()) as { code: string }).code).toBe('handle_taken');
    // A keyed retry by B is not a replay either: the handle is a redirect owned by A.
    expect((await create('b', old, {}, ulid())).status).toBe(HTTP_CONFLICT);
  });

  it("user B cannot see A's created agent or replay A's keyed create", async () => {
    const handle = freshHandle();
    const key = ulid();
    const made = await create('a', handle, {}, key);
    expect(made.status).toBe(HTTP_CREATED);
    const agent = (await made.json()) as AgentJson;
    const get = await call('GET', `/v1/agents/${agent.id}`, 'b');
    expect(get.status).toBe(HTTP_NOT_FOUND);
    const replay = await create('b', handle, {}, key);
    expect(replay.status).toBe(HTTP_CONFLICT);
    const owned = await withUserContext(pool, USER_B, (c) =>
      c.query('SELECT 1 FROM registry.agent WHERE id = $1', [agent.id]),
    );
    expect(owned.rowCount).toBe(0);
  });
});

/**
 * Model save through the dev plaintext AgentAdmin client against a real agent-registry.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it. The clients come from
 * the real `buildClients` with `devPlaintextRegistryAdmin: true` and no mTLS, so a 503
 * `agent_admin_unavailable` here means the dev fallback regressed.
 */
import { withUserContext } from '@magnet/db';
import { createLogger, startGrpcServer, startHttpServer } from '@magnet/service-kit';
import type { GrpcServer, HttpServer } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerAdmin } from '../../../../services/agent-registry/src/admin.js';
import { registerAgents } from '../../../../services/agent-registry/src/agents.js';
import { buildClients } from '../../../../services/platform-api/src/clients.js';
import { createRoutes } from '../../../../services/platform-api/src/routes.js';
import { stubDirectory, stubVerifier } from '../../../../services/platform-api/src/test-helpers.js';
import { ensureApiTestRole } from './platform-api-roles.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const USER_A = ulid();
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_UNPROCESSABLE = 422;
const HTTP_UNAVAILABLE = 503;
const HANDLE_SUFFIX_LEN = 10;

interface AgentJson {
  id: string;
  version: number | null;
  model_provider: string | null;
}

describe.skipIf(!hasDb)('model save via dev plaintext AgentAdmin (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  let apiPool: pg.Pool;
  let registry: GrpcServer;
  let platform: HttpServer;
  let base: string;

  const call = (method: string, path: string, body: unknown): Promise<Response> =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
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
    const clients = buildClients({
      registry: `http://127.0.0.1:${registry.port}`,
      devPlaintextRegistryAdmin: true,
    });
    platform = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger,
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: USER_A }, USER_A),
        agents: clients.agents,
        agentAdmin: clients.agentAdmin,
        pool: apiPool,
        webOrigin: 'https://app.example',
      }),
    });
    base = `http://127.0.0.1:${platform.port}`;
    await withUserContext(pool, USER_A, (c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        USER_A,
        `u${USER_A.toLowerCase()}`,
      ]),
    );
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await platform?.close();
    await registry?.close();
    await Promise.all([pool?.end(), apiPool?.end()]);
  });

  it('is undefined in production mode (no plaintext fallback)', () => {
    const c = buildClients({ registry: 'http://r', devPlaintextRegistryAdmin: false });
    expect(c.agentAdmin).toBeUndefined();
  });

  it('reaches the registry: unacknowledged change is 422, acknowledged is 200, never 503', async () => {
    const handle = `t${ulid().slice(-HANDLE_SUFFIX_LEN).toLowerCase()}`;
    const made = await call('POST', '/v1/agents', { handle, role: 'dev' });
    expect(made.status).toBe(HTTP_CREATED);
    const agent = (await made.json()) as AgentJson;
    const model = { provider: 'anthropic', model: 'claude-x', expected_version: agent.version };

    const gated = await call('PUT', `/v1/agents/${agent.id}/model`, model);
    expect(gated.status).not.toBe(HTTP_UNAVAILABLE);
    expect(gated.status).toBe(HTTP_UNPROCESSABLE);
    expect(((await gated.json()) as { code: string }).code).toBe('eval_required');

    const saved = await call('PUT', `/v1/agents/${agent.id}/model`, {
      ...model,
      acknowledge: true,
    });
    expect(saved.status).toBe(HTTP_OK);
    expect(((await saved.json()) as AgentJson).model_provider).toBe('anthropic');
  });
});

/**
 * Agent archive through the real agent-registry (dev plaintext AgentAdmin) on plain Postgres.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it. Covers the whole path:
 * DELETE archives, GET still reads the agent, the list hides it, another tenant gets 404, a repeat
 * DELETE is a no-op, and the agent's thread events stay readable.
 */
import { createPool, withUserContext } from '@magnet/db';
import { createLogger, startGrpcServer, startHttpServer } from '@magnet/service-kit';
import type { GrpcServer, HttpServer } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerAdmin } from '../../../../services/agent-registry/src/admin.js';
import { registerAgents } from '../../../../services/agent-registry/src/agents.js';
import { buildClients } from '../../../../services/platform-api/src/clients.js';
import { createRoutes } from '../../../../services/platform-api/src/routes.js';
import {
  insertMessage,
  stubDirectory,
  stubVerifier,
} from '../../../../services/platform-api/src/test-helpers.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const USER_A = ulid();
const USER_B = ulid();
const HANDLE_SUFFIX_LEN = 10;

interface AgentJson {
  id: string;
  status: string;
  version: number | null;
}

describe.skipIf(!hasDb)('DELETE /v1/agents/:id on a real registry (requires DATABASE_URL)', () => {
  let registryPool: pg.Pool;
  let platformPool: pg.Pool;
  let registry: GrpcServer;
  let platform: HttpServer;
  let base: string;
  /** USER_A's first agent: the registry makes it the default, which can't be archived. */
  let defaultAgentId: string;

  const call = (method: string, path: string, user = 'a', body?: unknown): Promise<Response> =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const create = async (user = 'a'): Promise<AgentJson> => {
    const handle = `t${ulid().slice(-HANDLE_SUFFIX_LEN).toLowerCase()}`;
    const res = await call('POST', '/v1/agents', user, { handle, role: 'dev' });
    expect(res.status).toBe(201);
    return (await res.json()) as AgentJson;
  };

  const del = (id: string, version: number | null, user = 'a'): Promise<Response> =>
    call('DELETE', `/v1/agents/${id}?expected_version=${String(version)}`, user);

  const listIds = async (query = ''): Promise<string[]> => {
    const res = await call('GET', `/v1/agents?limit=100${query}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { agents: AgentJson[] }).agents.map((a) => a.id);
  };

  beforeAll(async () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    registryPool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    registryPool.on('connect', (c) => {
      void c.query('SET ROLE registry_service');
    });
    platformPool = createPool(process.env.DATABASE_URL ?? '');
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
        userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
        agents: clients.agents,
        agentAdmin: clients.agentAdmin,
        pool: platformPool,
        webOrigin: 'https://app.example',
      }),
    });
    base = `http://127.0.0.1:${platform.port}`;
    for (const id of [USER_A, USER_B]) {
      await withUserContext(registryPool, id, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          id,
          `u${id.toLowerCase()}`,
        ]),
      );
    }
    defaultAgentId = (await create()).id;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await platform?.close();
    await registry?.close();
    await registryPool?.end();
    await platformPool?.end();
  });

  it('archives: 204, still readable as archived, hidden from the list unless asked for', async () => {
    const agent = await create();
    expect(await listIds()).toContain(agent.id);

    const res = await del(agent.id, agent.version);
    expect(res.status).toBe(204);

    const read = await call('GET', `/v1/agents/${agent.id}`);
    expect(read.status).toBe(200);
    expect(((await read.json()) as AgentJson).status).toBe('archived');
    expect(await listIds()).not.toContain(agent.id);
    expect(await listIds('&include_archived=true')).toContain(agent.id);
  });

  it('a repeated DELETE is a no-op 204', async () => {
    const agent = await create();
    expect((await del(agent.id, agent.version)).status).toBe(204);
    expect((await del(agent.id, agent.version)).status).toBe(204);
    const read = await call('GET', `/v1/agents/${agent.id}`);
    expect(((await read.json()) as AgentJson).status).toBe('archived');
  });

  it('another tenant gets 404 and the agent stays active', async () => {
    const agent = await create();
    const res = await del(agent.id, agent.version, 'b');
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe('not_found');
    const read = await call('GET', `/v1/agents/${agent.id}`);
    expect(((await read.json()) as AgentJson).status).toBe('active');
  });

  it('a stale expected_version is 409 version_conflict with the active agent', async () => {
    const agent = await create();
    const res = await del(agent.id, (agent.version ?? 1) + 1);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; agent: AgentJson };
    expect(body.code).toBe('version_conflict');
    expect(body.agent.id).toBe(agent.id);
    expect(body.agent.status).toBe('active');
  });

  it('the default agent cannot be archived (409 default_agent)', async () => {
    const agent = await create();
    await withUserContext(registryPool, USER_A, (c) =>
      c.query('UPDATE registry."user" SET default_agent_id = $2 WHERE id = $1', [USER_A, agent.id]),
    );
    try {
      const res = await del(agent.id, agent.version);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe('default_agent');
    } finally {
      await withUserContext(registryPool, USER_A, (c) =>
        c.query('UPDATE registry."user" SET default_agent_id = $2 WHERE id = $1', [
          USER_A,
          defaultAgentId,
        ]),
      );
    }
  });

  it('keeps the thread events readable after the agent is archived', async () => {
    const agent = await create();
    const threadId = ulid();
    const eventId = await insertMessage(platformPool, USER_A, threadId);
    expect((await del(agent.id, agent.version)).status).toBe(204);
    const res = await call('GET', `/v1/threads/${threadId}/events`);
    expect(res.status).toBe(200);
    const events = ((await res.json()) as { events: { id: string }[] }).events;
    expect(events.map((e) => e.id)).toContain(eventId);
  });

  describe('POST /v1/agents/:id:unarchive', () => {
    const unarchive = (id: string, version: number | null, user = 'a'): Promise<Response> =>
      call('POST', `/v1/agents/${id}:unarchive?expected_version=${String(version)}`, user);

    it('restores an archived agent: 200 active, listed again, repeat is a no-op', async () => {
      const agent = await create();
      expect((await del(agent.id, agent.version)).status).toBe(204);
      expect(await listIds()).not.toContain(agent.id);

      const res = await unarchive(agent.id, agent.version);
      expect(res.status).toBe(200);
      const body = (await res.json()) as AgentJson;
      expect(body).toMatchObject({ id: agent.id, status: 'active' });
      expect(await listIds()).toContain(agent.id);
      expect((await unarchive(agent.id, agent.version)).status).toBe(200);
    });

    it('another tenant gets 404 and the agent stays archived', async () => {
      const agent = await create();
      expect((await del(agent.id, agent.version)).status).toBe(204);
      const res = await unarchive(agent.id, agent.version, 'b');
      expect(res.status).toBe(404);
      expect(((await res.json()) as { code: string }).code).toBe('not_found');
      const read = await call('GET', `/v1/agents/${agent.id}`);
      expect(((await read.json()) as AgentJson).status).toBe('archived');
    });

    it('a stale expected_version is 409 version_conflict with the archived agent', async () => {
      const agent = await create();
      expect((await del(agent.id, agent.version)).status).toBe(204);
      const res = await unarchive(agent.id, (agent.version ?? 1) + 1);
      expect(res.status).toBe(409);
      const body = (await res.json()) as { code: string; agent: AgentJson };
      expect(body.code).toBe('version_conflict');
      expect(body.agent).toMatchObject({ id: agent.id, status: 'archived' });
    });

    it('the default agent can be neither archived nor permanently deleted', async () => {
      const read = await call('GET', `/v1/agents/${defaultAgentId}`);
      const version = ((await read.json()) as AgentJson).version;
      const archive = await del(defaultAgentId, version);
      expect(archive.status).toBe(409);
      expect(((await archive.json()) as { code: string }).code).toBe('default_agent');
      const purge = await call('DELETE', `/v1/agents/${defaultAgentId}/permanent`);
      expect(purge.status).toBe(409);
      expect(((await purge.json()) as { code: string }).code).toBe('not_archived');
      expect(await listIds()).toContain(defaultAgentId);
    });
  });

  describe('DELETE /v1/agents/:id/permanent', () => {
    const purge = (id: string, user = 'a'): Promise<Response> =>
      call('DELETE', `/v1/agents/${id}/permanent`, user);
    const count = async (sql: string, id: string): Promise<number> =>
      Number(
        (await withUserContext(platformPool, USER_A, (c) => c.query<{ n: string }>(sql, [id])))
          .rows[0]?.n,
      );

    it('refuses an agent that is not archived (409 not_archived) and keeps it', async () => {
      const agent = await create();
      const res = await purge(agent.id);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe('not_archived');
      expect((await call('GET', `/v1/agents/${agent.id}`)).status).toBe(200);
    });

    it('deletes an archived agent with its routines and room links, then 404s', async () => {
      const agent = await create();
      const mate = await create();
      const newRoom = async (title: string): Promise<string> =>
        (
          (await (
            await call('POST', '/v1/rooms', 'a', {
              title,
              agent_ids: [agent.id, mate.id],
              lead_agent_id: agent.id,
            })
          ).json()) as { id: string }
        ).id;
      const room = { id: await newRoom('Doomed') };
      const other = await newRoom('Also led');
      await withUserContext(platformPool, USER_A, (c) =>
        c.query(
          `INSERT INTO scheduling.routine (id, user_id, agent_id, name, kind, cron, prompt)
           VALUES ($1, $2, $3, 'r', 'schedule', '0 9 * * *', 'p')`,
          [ulid(), USER_A, agent.id],
        ),
      );
      expect((await del(agent.id, agent.version)).status).toBe(204);

      expect((await purge(agent.id)).status).toBe(204);

      expect((await call('GET', `/v1/agents/${agent.id}`)).status).toBe(404);
      expect(await listIds('&include_archived=true')).not.toContain(agent.id);
      expect(
        await count('SELECT count(*) AS n FROM scheduling.routine WHERE agent_id = $1', agent.id),
      ).toBe(0);
      expect(
        await count('SELECT count(*) AS n FROM runtime.room_member WHERE agent_id = $1', agent.id),
      ).toBe(0);
      const after = (await (await call('GET', `/v1/rooms/${room.id}`)).json()) as {
        lead_agent_id: string | null;
        version: number;
        members: { agent_id: string }[];
      };
      expect(after).toMatchObject({ lead_agent_id: mate.id, version: 2 });
      expect(after.members.map((m) => m.agent_id)).toEqual([mate.id]);
      const events = await withUserContext(platformPool, USER_A, (c) =>
        c.query<{ payload: { roomId: string } }>(
          `SELECT payload FROM event_log.event
           WHERE type = 'room.lead_changed' AND payload->>'previousLeadAgentId' = $1`,
          [agent.id],
        ),
      );
      const changes = events.rows.map((r) => r.payload);
      expect(changes.map((p) => p.roomId).sort()).toEqual([room.id, other].sort());
      expect(changes[0]).toMatchObject({ leadAgentId: mate.id, reason: 'agent_deleted' });
      expect((await purge(agent.id)).status).toBe(404);
    });

    it('is 404 for another tenant and leaves the archived agent intact', async () => {
      const agent = await create();
      expect((await del(agent.id, agent.version)).status).toBe(204);
      expect((await purge(agent.id, 'b')).status).toBe(404);
      const read = await call('GET', `/v1/agents/${agent.id}`);
      expect(((await read.json()) as AgentJson).status).toBe('archived');
    });

    it('is 400 for a malformed id', async () => {
      expect((await purge('nope')).status).toBe(400);
    });
  });
});

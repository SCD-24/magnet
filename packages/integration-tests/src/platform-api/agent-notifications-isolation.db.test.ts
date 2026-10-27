/**
 * Cross-user isolation and optimistic concurrency of GET/PUT /v1/agents/{id}/notifications
 * against real Postgres RLS.
 *
 * Needs a Postgres migrated through 0023 (`DATABASE_URL`); skipped cleanly without it. It runs
 * in the DB CI job. platform-api routes are wired to the real agent-registry handlers, so a
 * dropped `tenant_isolation` policy or a broken version check fails here.
 */
import { createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { withUserContext } from '@magnet/db';
import { AgentAdmin, ChannelLinks } from '@magnet/guard-proto';
import { createLogger, startGrpcServer, startHttpServer } from '@magnet/service-kit';
import type { GrpcServer, HttpServer } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerAdmin } from '../../../../services/agent-registry/src/admin.js';
import { registerChannelLinks } from '../../../../services/agent-registry/src/channel-links.js';
import { createRoutes } from '../../../../services/platform-api/src/routes.js';
import {
  stubAgents,
  stubDirectory,
  stubVerifier,
} from '../../../../services/platform-api/src/test-helpers.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const USER_A = ulid();
const USER_B = ulid();
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HANDLE_SUFFIX_LEN = 10;
const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

type Caller = 'a' | 'b';

interface Notifications {
  agent_id: string;
  timezone: string;
  batch_window_secs: number;
  quiet_start_min: number | null;
  quiet_end_min: number | null;
  version: number;
}

describe.skipIf(!hasDb)(
  'agent notifications isolation and concurrency (requires DATABASE_URL)',
  () => {
    let pool: pg.Pool;
    let registry: GrpcServer;
    let platform: HttpServer;
    let base: string;
    let agentA: string;

    const path = (id: string): string => `/v1/agents/${id}/notifications`;
    const http = (method: string, id: string, user: Caller, body?: unknown): Promise<Response> =>
      fetch(`${base}${path(id)}`, {
        method,
        headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const put = (id: string, user: Caller, over: object = {}): Promise<Response> =>
      http('PUT', id, user, {
        quiet_start_min: 1320,
        quiet_end_min: 420,
        timezone: 'Europe/Berlin',
        batch_window_secs: 900,
        expected_version: 0,
        ...over,
      });
    const read = async (res: Response): Promise<Notifications> =>
      (await res.json()) as Notifications;

    /** Every notification-prefs row stored for A's agent, read as A. */
    const rowsA = (): Promise<unknown[]> =>
      withUserContext(pool, USER_A, async (c) => {
        const r = await c.query(
          'SELECT timezone, batch_window_secs, quiet_start_min, quiet_end_min, version FROM registry.agent_notification_prefs WHERE agent_id = $1',
          [agentA],
        );
        return r.rows;
      });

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
          registerAdmin(r, pool);
          registerChannelLinks(r, pool);
        },
      });
      const transport = createGrpcTransport({ baseUrl: `http://127.0.0.1:${registry.port}` });
      const admin = createClient(AgentAdmin, transport);
      platform = await startHttpServer({
        service: 'platform-api',
        port: 0,
        host: '127.0.0.1',
        logger,
        handler: createRoutes({
          verifier: stubVerifier,
          userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
          agents: stubAgents(() => ({})),
          channels: createClient(ChannelLinks, transport),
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
          model: { provider: 'anthropic', id: 'm1' },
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

    it('GET before any save returns defaults at version 0', async () => {
      const res = await http('GET', agentA, 'a');
      expect(res.status).toBe(HTTP_OK);
      expect(await read(res)).toEqual({
        agent_id: agentA,
        quiet_start_min: null,
        quiet_end_min: null,
        timezone: 'UTC',
        batch_window_secs: 900,
        version: 0,
      });
    });

    it("user B cannot read or write A's agent notifications (404, nothing stored)", async () => {
      const get = await http('GET', agentA, 'b');
      const getText = await get.text();
      expect(get.status).toBe(HTTP_NOT_FOUND);
      const missing = await http('GET', ulid(), 'b');
      expect(missing.status).toBe(HTTP_NOT_FOUND);
      expect(getText).toBe(await missing.text().then((t) => t.replace(/[0-9A-Z]{26}/g, agentA)));
      const set = await put(agentA, 'b', { timezone: 'Asia/Tokyo' });
      expect(set.status).toBe(HTTP_NOT_FOUND);
      expect((await put(ulid(), 'b')).status).toBe(HTTP_NOT_FOUND);
      expect(await rowsA()).toEqual([]);
    });

    it('owner saves, versions increment, and a stale version gets 409 with current settings', async () => {
      const first = await put(agentA, 'a');
      expect(first.status).toBe(HTTP_OK);
      expect((await read(first)).version).toBe(1);
      const second = await put(agentA, 'a', { batch_window_secs: 300, expected_version: 1 });
      expect((await read(second)).version).toBe(2);
      const stale = await put(agentA, 'a', { batch_window_secs: 120, expected_version: 1 });
      expect(stale.status).toBe(HTTP_CONFLICT);
      const body = (await stale.json()) as { code: string; notifications: Notifications };
      expect(body.code).toBe('version_conflict');
      expect(body.notifications).toMatchObject({
        agent_id: agentA,
        version: 2,
        batch_window_secs: 300,
      });
      expect(await read(await http('GET', agentA, 'a'))).toMatchObject({
        version: 2,
        batch_window_secs: 300,
      });
    });

    it('exactly one of two concurrent saves at the same version wins', async () => {
      const current = await read(await http('GET', agentA, 'a'));
      const [x, y] = await Promise.all([
        put(agentA, 'a', { batch_window_secs: 600, expected_version: current.version }),
        put(agentA, 'a', { batch_window_secs: 1200, expected_version: current.version }),
      ]);
      expect([x.status, y.status].sort()).toEqual([HTTP_OK, HTTP_CONFLICT]);
      const after = await read(await http('GET', agentA, 'a'));
      expect(after.version).toBe(current.version + 1);
      expect([600, 1200]).toContain(after.batch_window_secs);
      expect(await rowsA()).toHaveLength(1);
    });
  },
);

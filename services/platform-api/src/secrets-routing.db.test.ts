/**
 * PATCH /v1/secrets/:id/routing over real Postgres: the row update, the route trigger
 * (user_secret_route_conflict) and the rollback when the gateway fails all run for real.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a `_test` database); skipped cleanly without it.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createPool, listUserSecrets, migrate, withUserContext } from '@magnet/db';
import type { Agents, UserSecrets } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const FAKE_VALUE = 'fake-value-do-not-store-7c41aa';
const HOST = 'api.github.com';
const AGENT = '01HZX3K9Q2M8R5T7V0W4Y6B1CD';

describe.skipIf(databaseUrl === undefined)('PATCH routing (requires DATABASE_URL)', () => {
  const user = ulid();
  const putSecret = vi.fn();
  const putHostRoutes = vi.fn();
  const deleteSecret = vi.fn();
  const getAgent = vi.fn();
  const userSecrets = { putSecret, putHostRoutes, deleteSecret } as unknown as Client<
    typeof UserSecrets
  >;
  const agents = { getAgent } as unknown as Client<typeof Agents>;
  let admin: pg.Pool;
  let api: pg.Pool;
  let server: HttpServer;
  let base: string;

  const call = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const create = async (name: string, extra: object = {}): Promise<string> => {
    // A secret that lists no agent is nobody's and clashes with nothing (#45 W8): tick one agent.
    const body = {
      name,
      host: HOST,
      scheme: 'bearer',
      value: FAKE_VALUE,
      agentIds: [AGENT],
      ...extra,
    };
    const res = await call('POST', '/v1/secrets', body);
    expect(res.status).toBe(HTTP_CREATED);
    return ((await res.json()) as { id: string }).id;
  };
  const patch = (id: string, body: unknown) => call('PATCH', `/v1/secrets/${id}/routing`, body);
  const rowOf = async (id: string) =>
    (await withUserContext(admin, user, (c) => listUserSecrets(c, user))).find((r) => r.id === id);
  const wipe = () =>
    withUserContext(admin, user, (c) =>
      c.query('DELETE FROM runtime.user_secret WHERE user_id = $1', [user]),
    );

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    api = createPool(databaseUrl ?? '');
    server = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: user }, user),
        agents,
        pool: api,
        userSecrets,
        webOrigin: 'https://app.example',
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    await server?.close();
    await wipe().catch(() => undefined);
    await Promise.all([admin?.end(), api?.end()]);
  });
  beforeEach(async () => {
    await wipe();
    putSecret.mockReset().mockResolvedValue({});
    putHostRoutes.mockReset().mockResolvedValue({});
    deleteSecret.mockReset().mockResolvedValue({});
    getAgent.mockReset().mockResolvedValue({});
  });

  it('updates the routing columns and sends the full set-route list of the host', async () => {
    const mine = await create('mine', { pathPrefixes: ['/m'] });
    await create('other', { pathPrefixes: ['/o'] });
    const body = {
      ...{ pathPrefixes: ['/Repos/Acme/'], agentIds: [AGENT] },
      ...{ unscopedDefault: true, respectExistingAuth: true },
    };
    expect((await patch(mine, body)).status).toBe(HTTP_OK);
    expect(await rowOf(mine)).toMatchObject({
      ...{ path_prefixes: ['/repos/acme'], agent_ids: [AGENT] },
      ...{ unscoped_default: true, respect_existing_auth: true },
    });
    const req = putHostRoutes.mock.calls[0]?.[0] as { host: string; routes: { handle: string }[] };
    expect(req.host).toBe(HOST);
    expect(req.routes.map((r) => r.handle).sort()).toEqual(['user.mine', 'user.other']);
  });

  it('rolls the row back and answers 502 when the gateway fails', async () => {
    const mine = await create('mine', { pathPrefixes: ['/a'] });
    putHostRoutes.mockRejectedValueOnce(new ConnectError('down', Code.Internal));
    expect((await patch(mine, { pathPrefixes: ['/b'], unscopedDefault: true })).status).toBe(
      HTTP_BAD_GATEWAY,
    );
    expect(await rowOf(mine)).toMatchObject({ path_prefixes: ['/a'], unscoped_default: false });
  });

  it('answers 409 naming the other secret and leaves the row, via the pre-check', async () => {
    await create('taken', { pathPrefixes: ['/a'] });
    const mine = await create('mine', { pathPrefixes: ['/m'] });
    const res = await patch(mine, { pathPrefixes: ['/a'] });
    expect(res.status).toBe(HTTP_CONFLICT);
    const json = (await res.json()) as { code: string; message: string };
    expect(json.code).toBe('secret_conflict');
    expect(json.message).toContain('"taken"');
    expect(json.message).toContain('/a');
    expect(await rowOf(mine)).toMatchObject({ path_prefixes: ['/m'] });
    expect(putHostRoutes).not.toHaveBeenCalled();
  });

  it('names the winner from the trigger when a concurrent insert commits after the pre-check', async () => {
    const mine = await create('mine', { pathPrefixes: ['/m'] });
    const racer = await admin.connect();
    try {
      // The racer's uncommitted row is invisible to the pre-check but holds the host's advisory lock.
      await racer.query('BEGIN');
      await racer.query("SELECT set_config('app.user_id', $1, true)", [user]);
      await racer.query(
        `INSERT INTO runtime.user_secret (user_id, name, host, scheme, status, set_at, path_prefixes, agent_ids)
         VALUES ($1, 'racer', $2, 'bearer', 'set', now(), '{/a}', ARRAY[$3::text])`,
        [user, HOST, AGENT],
      );
      const pending = patch(mine, { pathPrefixes: ['/a'] });
      await vi.waitFor(async () => {
        const waiting = await admin.query(
          "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
        );
        expect(waiting.rowCount).toBeGreaterThan(0);
      });
      await racer.query('COMMIT');
      const res = await pending;
      expect(res.status).toBe(HTTP_CONFLICT);
      const json = (await res.json()) as { code: string; message: string };
      expect(json.code).toBe('secret_conflict');
      expect(json.message).toContain('"racer"');
    } finally {
      await racer.query('ROLLBACK').catch(() => undefined);
      racer.release();
    }
    expect(await rowOf(mine)).toMatchObject({ path_prefixes: ['/m'] });
    expect(putHostRoutes).not.toHaveBeenCalled();
  });

  it('answers 409 for a revoked secret and leaves the row', async () => {
    const mine = await create('mine', { pathPrefixes: ['/m'] });
    expect((await call('DELETE', `/v1/secrets/${mine}`)).status).toBe(204);
    const res = await patch(mine, { unscopedDefault: true });
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(((await res.json()) as { code: string }).code).toBe('secret_revoked');
    expect(await rowOf(mine)).toMatchObject({ status: 'revoked', unscoped_default: false });
  });

  describe('two writers of one host', () => {
    type Sent = {
      routes: { handle: string; askEachTime: boolean; respectExistingAuth: boolean }[];
      generation: bigint;
    };
    const sentRoute = (call: unknown[] | undefined, handle: string) =>
      (call?.[0] as Sent).routes.find((r) => r.handle === handle);
    const lockWaiters = () =>
      vi.waitFor(async () => {
        const waiting = await admin.query(
          "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
        );
        expect(waiting.rowCount).toBeGreaterThan(0);
      });
    // Holds the first gateway write open, so the first writer keeps its transaction (and the host
    // lock) while the second one starts; the second must queue instead of reading stale routes.
    const holdFirstWrite = () => {
      let release: () => void = () => undefined;
      const held = new Promise<object>((resolve) => (release = () => resolve({})));
      putHostRoutes.mockImplementationOnce(() => held);
      return release;
    };

    it('keeps ask_each_time in the last host index when another PATCH of the host races it', async () => {
      const first = await create('first', { pathPrefixes: ['/a'] });
      const second = await create('second', { pathPrefixes: ['/b'] });
      putHostRoutes.mockClear();
      const release = holdFirstWrite();
      const flag = patch(first, { askEachTime: true });
      await vi.waitFor(() => expect(putHostRoutes).toHaveBeenCalledTimes(1));
      // respectExistingAuth is not a column of the route trigger: only the new lock can queue it.
      const other = patch(second, { respectExistingAuth: true });
      await lockWaiters();
      release();
      expect([(await flag).status, (await other).status]).toEqual([HTTP_OK, HTTP_OK]);
      const last = putHostRoutes.mock.calls.at(-1);
      expect(sentRoute(last, 'user.first')?.askEachTime).toBe(true);
      expect(sentRoute(last, 'user.second')?.respectExistingAuth).toBe(true);
      // The queued writer takes its generation after the first has finished: it is the higher one.
      const generations = putHostRoutes.mock.calls.map(([req]) => (req as Sent).generation);
      expect(generations).toHaveLength(2);
      expect(generations[0]).toBeGreaterThan(0n);
      expect(generations[1]).toBeGreaterThan(generations[0] as bigint);
      expect(await rowOf(first)).toMatchObject({ ask_each_time: true });
    });

    it('keeps ask_each_time in the host index when a value upload of another secret races it', async () => {
      const first = await create('first', { pathPrefixes: ['/a'] });
      const second = await create('second', { pathPrefixes: ['/b'] });
      putHostRoutes.mockClear();
      const release = holdFirstWrite();
      const flag = patch(first, { askEachTime: true });
      await vi.waitFor(() => expect(putHostRoutes).toHaveBeenCalledTimes(1));
      const upload = call('PUT', `/v1/secrets/${second}/value`, { value: FAKE_VALUE });
      await lockWaiters();
      release();
      expect([(await flag).status, (await upload).status]).toEqual([HTTP_OK, HTTP_OK]);
      const sent = putSecret.mock.calls.at(-1)?.[0] as Sent;
      expect(sent.routes.find((r) => r.handle === 'user.first')?.askEachTime).toBe(true);
      expect(await rowOf(first)).toMatchObject({ ask_each_time: true });
    });

    it('keeps ask_each_time in the host index when a revoke of another secret races it', async () => {
      const first = await create('first', { pathPrefixes: ['/a'] });
      const second = await create('second', { pathPrefixes: ['/b'] });
      putHostRoutes.mockClear();
      const release = holdFirstWrite();
      const flag = patch(first, { askEachTime: true });
      await vi.waitFor(() => expect(putHostRoutes).toHaveBeenCalledTimes(1));
      const revoke = call('DELETE', `/v1/secrets/${second}`);
      await lockWaiters();
      release();
      expect([(await flag).status, (await revoke).status]).toEqual([HTTP_OK, 204]);
      const sent = deleteSecret.mock.calls.at(-1)?.[0] as Sent;
      expect(sent.routes.map((r) => [r.handle, r.askEachTime])).toEqual([['user.first', true]]);
    });
  });
});

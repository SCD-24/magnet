/**
 * /v1/secrets over real Postgres RLS and grants: the routes run as platform_api_secrets, which
 * reads, inserts and updates one user's rows and deletes only revoked ones. A failed value store rolls the
 * created row back, and the value is in no column.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a `_test` database); skipped cleanly without it.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { SecretSummary } from '@magnet/api-contract/secrets';
import {
  createPool,
  insertSecretRequest,
  listUserSecrets,
  migrate,
  withUserContext,
} from '@magnet/db';
import type { UserSecrets } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { SECRET_WRITE_TIMEOUT_MS } from './secrets-gateway.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const FAKE_VALUE = 'fake-value-do-not-store-5d2e81';
const AGENT = '01HZX3K9Q2M8R5T7V0W4Y6B1CD';
// A secret that lists no agent is nobody's and clashes with nothing (#45 W8): tick one agent.
const CREATE = {
  ...{ name: 'github', host: 'api.github.com', scheme: 'bearer', value: FAKE_VALUE },
  agentIds: [AGENT],
};

describe.skipIf(databaseUrl === undefined)('secret routes RLS (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  const putSecret = vi.fn();
  const deleteSecret = vi.fn();
  const getPublicValues = vi.fn();
  const userSecrets = { putSecret, deleteSecret, getPublicValues } as unknown as Client<
    typeof UserSecrets
  >;
  let admin: pg.Pool;
  let api: pg.Pool;
  let server: HttpServer;
  let base: string;

  const call = (method: string, path: string, body?: unknown, who = 'a'): Promise<Response> =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer good-${who}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const rowsOf = (user: string) => withUserContext(admin, user, (c) => listUserSecrets(c, user));
  const seedPending = (user: string, name: string, host: string) =>
    withUserContext(admin, user, (c) =>
      insertSecretRequest(c, { userId: user, name, host, scheme: 'bearer' }),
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
        userDirectory: stubDirectory({ a: userA, b: userB }, userA),
        agents: { getAgent: vi.fn().mockResolvedValue({}) } as never,
        pool: api,
        userSecrets,
        webOrigin: 'https://app.example',
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    // The pools and server are unset when beforeAll failed; teardown must not throw over that.
    await server?.close();
    for (const user of [userA, userB]) {
      await withUserContext(admin, user, (c) =>
        c.query('DELETE FROM runtime.user_secret WHERE user_id = $1', [user]),
      ).catch(() => undefined);
    }
    await Promise.all([admin?.end(), api?.end()]);
  });
  beforeEach(async () => {
    for (const user of [userA, userB]) {
      await withUserContext(admin, user, (c) =>
        c.query('DELETE FROM runtime.user_secret WHERE user_id = $1', [user]),
      );
    }
    putSecret.mockReset().mockResolvedValue({});
    deleteSecret.mockReset().mockResolvedValue({});
    getPublicValues.mockReset().mockResolvedValue({ values: [] });
  });

  it('lists only the caller rows', async () => {
    await seedPending(userA, 'mine', 'mine.example.com');
    await seedPending(userB, 'theirs', 'theirs.example.com');
    const list = (await (await call('GET', '/v1/secrets')).json()) as unknown[];
    expect(list.map((s) => SecretSummary.parse(s).name)).toEqual(['mine']);
  });

  it("lists each row with its task's thread, also for a task long finished", async () => {
    const [task, thread, other] = [ulid(), ulid(), ulid()];
    const created = `INSERT INTO event_log.event (id, task_id, type, payload, occurred_at, user_id, source, trust)
      VALUES ($1, $2, 'task.created', $3, now(), $4, 'agent-runtime', 'system')`;
    for (const [user, threadId] of [
      [userB, other],
      [userA, thread],
    ] as const) {
      const payload = JSON.stringify({ taskId: task, threadId });
      await withUserContext(admin, user, (c) => c.query(created, [ulid(), task, payload, user]));
    }
    const input = {
      userId: userA,
      name: 'asked',
      host: 'a.example.com',
      scheme: 'bearer' as const,
    };
    await withUserContext(admin, userA, (c) => insertSecretRequest(c, { ...input, taskId: task }));
    await seedPending(userA, 'untasked', 'u.example.com');
    const list = (await (await call('GET', '/v1/secrets?status=pending')).json()) as unknown[];
    const rows = list.map((s) => SecretSummary.parse(s));
    expect(rows.map((r) => [r.name, r.threadId])).toEqual([
      ['asked', thread],
      ['untasked', null],
    ]);
  });

  it('creates a set row with the value only in the gateway call', async () => {
    const res = await call('POST', '/v1/secrets', CREATE);
    expect(res.status).toBe(HTTP_CREATED);
    expect(SecretSummary.parse(await res.json())).toMatchObject({ name: 'github', status: 'set' });
    expect(putSecret).toHaveBeenCalledTimes(1);
    const stored = await rowsOf(userA);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.set_at).not.toBeNull();
    expect(JSON.stringify(stored)).not.toContain(FAKE_VALUE);
  });

  it('rolls the created row back when the gateway fails, so the name is free again', async () => {
    putSecret.mockRejectedValueOnce(new ConnectError('down', Code.Internal));
    expect((await call('POST', '/v1/secrets', CREATE)).status).toBe(HTTP_BAD_GATEWAY);
    expect(await rowsOf(userA)).toEqual([]);
    expect((await call('POST', '/v1/secrets', CREATE)).status).toBe(HTTP_CREATED);
  });

  it('answers 409 for a taken host and for the name of a revoked secret', async () => {
    const made = (await (await call('POST', '/v1/secrets', CREATE)).json()) as { id: string };
    expect((await call('POST', '/v1/secrets', { ...CREATE, name: 'other' })).status).toBe(
      HTTP_CONFLICT,
    );
    expect((await call('DELETE', `/v1/secrets/${made.id}`)).status).toBe(HTTP_NO_CONTENT);
    expect((await call('POST', '/v1/secrets', CREATE)).status).toBe(HTTP_CONFLICT);
    const moved = { ...CREATE, name: 'again' };
    expect((await call('POST', '/v1/secrets', moved)).status).toBe(HTTP_CREATED);
  });

  it('keeps several secrets on one host by prefix, names the clash, and routes the rest on revoke', async () => {
    const mk = (name: string, pathPrefixes: string[]) =>
      call('POST', '/v1/secrets', { ...CREATE, name, pathPrefixes });
    const one = (await (await mk('one', ['/a'])).json()) as { id: string };
    expect((await mk('two', ['/b'])).status).toBe(HTTP_CREATED);
    const clash = await mk('three', ['/a']);
    expect(clash.status).toBe(HTTP_CONFLICT);
    expect(await clash.json()).toMatchObject({ message: expect.stringContaining('"one"') });
    expect(putSecret).toHaveBeenLastCalledWith(
      expect.objectContaining({
        routes: [
          expect.objectContaining({ handle: 'user.one' }),
          expect.objectContaining({ handle: 'user.two' }),
        ],
      }),
      { timeoutMs: SECRET_WRITE_TIMEOUT_MS },
    );
    expect((await call('DELETE', `/v1/secrets/${one.id}`)).status).toBe(HTTP_NO_CONTENT);
    expect(deleteSecret).toHaveBeenCalledWith(
      {
        ...{ userId: userA, name: 'one' },
        routes: [expect.objectContaining({ handle: 'user.two', prefixes: ['/b'] })],
        generation: expect.any(BigInt),
      },
      { timeoutMs: SECRET_WRITE_TIMEOUT_MS },
    );
  });

  it('fills a pending row with its metadata, replaces it, and revokes it', async () => {
    const pending = await seedPending(userA, 'jira', 'jira.example.com');
    const filled = await call('PUT', `/v1/secrets/${pending.id}/value`, { value: FAKE_VALUE });
    expect(filled.status).toBe(HTTP_OK);
    expect(putSecret).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: userA, name: 'jira', host: 'jira.example.com' }),
      { timeoutMs: SECRET_WRITE_TIMEOUT_MS },
    );
    const replaced = await call('PUT', `/v1/secrets/${pending.id}/value`, { value: 'fake-two' });
    expect(replaced.status).toBe(HTTP_OK);
    expect(putSecret).toHaveBeenCalledTimes(2);
    expect((await call('DELETE', `/v1/secrets/${pending.id}`)).status).toBe(HTTP_NO_CONTENT);
    expect(deleteSecret).toHaveBeenCalledWith(
      { userId: userA, name: 'jira', routes: [], generation: expect.any(BigInt) },
      { timeoutMs: SECRET_WRITE_TIMEOUT_MS },
    );
    expect((await rowsOf(userA))[0]?.status).toBe('revoked');
    const again = await call('PUT', `/v1/secrets/${pending.id}/value`, { value: 'fake-three' });
    expect(again.status).toBe(HTTP_CONFLICT);
  });

  it('deletes a revoked row for good, so its name can be created again', async () => {
    const made = (await (await call('POST', '/v1/secrets', CREATE)).json()) as { id: string };
    const record = `/v1/secrets/${made.id}/record`;
    expect((await call('DELETE', record)).status).toBe(HTTP_CONFLICT);
    expect((await call('DELETE', `/v1/secrets/${made.id}`)).status).toBe(HTTP_NO_CONTENT);
    expect((await call('DELETE', record)).status).toBe(HTTP_NO_CONTENT);
    expect(await rowsOf(userA)).toEqual([]);
    expect(deleteSecret).toHaveBeenCalledTimes(1);
    expect((await call('DELETE', record)).status).toBe(HTTP_NOT_FOUND);
    expect((await call('POST', '/v1/secrets', CREATE)).status).toBe(HTTP_CREATED);
  });

  it('keeps headers metadata without values and serves public values to the owner only', async () => {
    const injections = [
      { in: 'header', name: 'x-app-id', secret: false },
      { in: 'header', name: 'x-api-key', secret: true },
    ];
    const body = { name: 'two', host: 'two.example.com', scheme: 'headers', injections };
    const res = await call('POST', '/v1/secrets', { ...body, values: ['app-1', FAKE_VALUE] });
    expect(res.status).toBe(HTTP_CREATED);
    const made = SecretSummary.parse(await res.json());
    expect(made.injections).toEqual(injections);
    const replaced = await call('PUT', `/v1/secrets/${made.id}/value`, {
      values: ['app-2', FAKE_VALUE],
    });
    expect(SecretSummary.parse(await replaced.json()).injections).toEqual(injections);
    const stored = await rowsOf(userA);
    expect(stored[0]?.injections).toEqual(injections);
    expect(JSON.stringify(stored)).not.toMatch(new RegExp(`app-[12]|${FAKE_VALUE}`));

    const path = `/v1/secrets/${made.id}/public-values`;
    expect((await call('GET', path, undefined, 'b')).status).toBe(HTTP_NOT_FOUND);
    expect(getPublicValues).not.toHaveBeenCalled();
    getPublicValues.mockResolvedValue({ values: [{ name: 'x-app-id', value: 'app-2' }] });
    expect(await (await call('GET', path)).json()).toEqual({
      values: [{ name: 'x-app-id', value: 'app-2' }],
    });
    expect(getPublicValues).toHaveBeenCalledWith({ userId: userA, name: 'two' });
  });

  it("answers 404 for another user's id and leaves their row alone", async () => {
    const theirs = await seedPending(userB, 'theirs', 'theirs.example.com');
    const put = await call('PUT', `/v1/secrets/${theirs.id}/value`, { value: FAKE_VALUE });
    expect(put.status).toBe(HTTP_NOT_FOUND);
    expect((await call('DELETE', `/v1/secrets/${theirs.id}`)).status).toBe(HTTP_NOT_FOUND);
    expect((await call('DELETE', `/v1/secrets/${theirs.id}/record`)).status).toBe(HTTP_NOT_FOUND);
    expect(putSecret).not.toHaveBeenCalled();
    expect(deleteSecret).not.toHaveBeenCalled();
    expect((await rowsOf(userB))[0]?.status).toBe('pending');
  });
});

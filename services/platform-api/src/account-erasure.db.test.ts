/**
 * Account erasure request routes end to end over real Postgres RLS (Refs #1430, E2 slice 1): a
 * fresh step-up is needed, the 14-day grace period is the database clock's, one request is open
 * at a time, a cancel frees the slot, and nothing else of the account changes.
 *
 * Needs a Postgres (`DATABASE_URL`, migrated on start); skipped cleanly without it.
 */
import { createPool, migrate, withUserContext } from '@magnet/db';
import { AuthError, createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ERASURE_HOURLY_LIMIT } from './account-erasure.js';
import { createRoutes } from './routes.js';
import { insertAgentPair, stubAgents, stubDirectory } from './test-helpers.js';
import type { Verifier } from './routes.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_MANY = 429;
const DAY_S = 86_400;
const GRACE_DAYS = 14;
const PG_INSUFFICIENT_PRIVILEGE = '42501';
const PG_CHECK_VIOLATION = '23514';
const STALE_S = 301;
const FUTURE_S = 61;

/**
 * `good-<name>` is a plain login; `-stepup` carries a fresh step-up, `-stale` one 301 s old and
 * `-future` one 61 s ahead of the server clock; `-noacr` has a fresh `auth_time` but no step-up.
 */
const verifier: Verifier = {
  verify(input) {
    const token = (input ?? '').replace(/^Bearer\s+/i, '');
    if (!token.startsWith('good-')) return Promise.reject(new AuthError('invalid', 'bad'));
    const [subject = '', kind] = token.slice('good-'.length).split('-');
    const now = Math.floor(Date.now() / 1000);
    const authTime = { stepup: now, stale: now - STALE_S, future: now + FUTURE_S, noacr: now };
    const claims =
      kind === undefined
        ? {}
        : {
            authTime: authTime[kind as keyof typeof authTime],
            ...(kind === 'noacr' ? {} : { acr: 'stepup' }),
          };
    return Promise.resolve({
      issuer: 'https://issuer',
      subject,
      preferredUsername: 'name',
      email: `${subject}@example.com`,
      emailVerified: true,
      ...claims,
    });
  },
};

interface Req {
  id: string;
  state: string;
  user_id: string;
  requested_at: Date;
  grace_until: Date;
  reauth_at: Date;
  cancelled_at: Date | null;
}

describe.skipIf(!databaseUrl)('account erasure routes (integration, Refs #1430 E2s1)', () => {
  let server: HttpServer;
  let admin: pg.Pool;
  let api: pg.Pool;
  let base = '';
  let userA = '';
  let userB = '';
  let userC = '';
  let userD = '';
  let userE = '';
  let userF = '';

  /** Runs `fn` as `role` under the tenant `user`, in a transaction that is rolled back. */
  async function asRole<T>(
    role: string,
    user: string,
    fn: (c: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
      await c.query(`SET LOCAL ROLE ${role}`);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  }

  const rows = (user: string): Promise<Req[]> =>
    withUserContext(admin, user, async (c) => {
      const res = await c.query<Req>(
        'SELECT * FROM registry.erasure_request WHERE user_id = $1 ORDER BY requested_at',
        [user],
      );
      return res.rows;
    });

  const events = (user: string): Promise<{ type: string; payload: Record<string, unknown> }[]> =>
    withUserContext(admin, user, async (c) => {
      const res = await c.query<{ type: string; payload: Record<string, unknown> }>(
        `SELECT type, payload FROM event_log.event
         WHERE user_id = $1 AND type LIKE 'account.erasure_%' ORDER BY occurred_at`,
        [user],
      );
      return res.rows;
    });

  beforeAll(async () => {
    const url = databaseUrl ?? '';
    await migrate(url);
    userA = ulid();
    userB = ulid();
    [userC, userD, userE, userF] = [ulid(), ulid(), ulid(), ulid()];
    admin = createPool(url);
    api = createPool(url);
    await insertAgentPair(admin, userA);
    for (const u of [userB, userC, userD, userE, userF]) await insertAgentPair(admin, u);
    server = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier,
        userDirectory: stubDirectory(
          { a: userA, b: userB, c: userC, d: userD, e: userE, f: userF },
          userA,
        ),
        agents: stubAgents(() => ({})),
        pool: api,
        webOrigin: 'https://app.example',
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await server.close();
    await Promise.all([admin.end(), api.end()]);
  });

  const call = (method: string, token: string, body?: unknown): Promise<Response> =>
    fetch(`${base}/v1/account/erasure`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('1: refuses a missing, stale, future or step-up-less login with 403 and writes nothing', async () => {
    for (const token of ['good-e', 'good-e-stale', 'good-e-future', 'good-e-noacr']) {
      for (const method of ['POST', 'DELETE']) {
        const res = await call(method, token);
        expect(res.status, `${method} ${token}`).toBe(HTTP_FORBIDDEN);
        expect(((await res.json()) as { code: string }).code).toBe('step_up_required');
      }
    }
    expect(await rows(userE)).toEqual([]);
    expect(await events(userE)).toEqual([]);
  });

  it('2: files a request with a 14-day grace from the database clock and one event', async () => {
    const res = await call('POST', 'good-a-stepup');
    expect(res.status).toBe(HTTP_ACCEPTED);
    const made = (await res.json()) as { id: string; grace_until: string };
    const [row] = await rows(userA);
    expect(row?.id).toBe(made.id);
    expect(row?.state).toBe('pending');
    const grace = ((row?.grace_until.getTime() ?? 0) - (row?.requested_at.getTime() ?? 0)) / 1000;
    expect(Math.abs(grace - GRACE_DAYS * DAY_S)).toBeLessThanOrEqual(1);
    expect(new Date(made.grace_until).getTime()).toBe(row?.grace_until.getTime());
    expect(Math.abs((row?.reauth_at.getTime() ?? 0) - Date.now())).toBeLessThan(10_000);
    const logged = await events(userA);
    expect(logged).toHaveLength(1);
    expect(logged[0]?.type).toBe('account.erasure_requested');
    expect(logged[0]?.payload).toEqual({
      request_id: made.id,
      grace_until: row?.grace_until.toISOString(),
    });
    expect(JSON.stringify(logged)).not.toMatch(/@example\.com|agents\//);
    // The slice deletes and disables nothing: the user and the agents are untouched.
    const agents = await withUserContext(admin, userA, (c) =>
      c.query('SELECT 1 FROM registry.agent WHERE owner_id = $1 AND status = $2', [
        userA,
        'active',
      ]),
    );
    expect(agents.rowCount).toBe(2);
    const read = await call('GET', 'good-a');
    expect(read.status).toBe(HTTP_OK);
    expect(await read.json()).toMatchObject({ id: made.id, state: 'pending', cancelled_at: null });
  });

  it('3: a second request while one is pending answers 409 with the same grace_until', async () => {
    const [first] = await rows(userA);
    const res = await call('POST', 'good-a-stepup');
    expect(res.status).toBe(HTTP_CONFLICT);
    const body = (await res.json()) as { code: string; grace_until: string };
    expect(body.code).toBe('erasure_pending');
    expect(new Date(body.grace_until).getTime()).toBe(first?.grace_until.getTime());
    expect(await rows(userA)).toHaveLength(1);
    expect(await events(userA)).toHaveLength(1);
  });

  it('5: a cancel without a fresh step-up is refused and the request stays pending', async () => {
    const res = await call('DELETE', 'good-a');
    expect(res.status).toBe(HTTP_FORBIDDEN);
    expect((await rows(userA))[0]?.state).toBe('pending');
  });

  it('6: another user cannot read or cancel it; a user without one reads state none', async () => {
    const read = await call('GET', 'good-b');
    expect(read.status).toBe(HTTP_OK);
    expect(await read.json()).toEqual({ state: 'none', id: null, grace_until: null });
    const cancel = await call('DELETE', 'good-b-stepup');
    expect(cancel.status).toBe(HTTP_NOT_FOUND);
    expect((await rows(userA))[0]?.state).toBe('pending');
    expect(await rows(userB)).toEqual([]);
    // Row-level security: B sees none of A's rows even when it asks for them by id.
    const seen = await withUserContext(admin, userB, (c) =>
      c.query('SELECT 1 FROM registry.erasure_request WHERE user_id = $1', [userA]),
    );
    expect(seen.rowCount).toBe(0);
  });

  it('4: a cancel with step-up records one event and frees the slot for a new request', async () => {
    const res = await call('DELETE', 'good-a-stepup');
    expect(res.status).toBe(HTTP_OK);
    const [first] = await rows(userA);
    expect(first?.state).toBe('cancelled');
    expect(first?.cancelled_at).not.toBeNull();
    expect((await events(userA)).map((e) => e.type)).toEqual([
      'account.erasure_requested',
      'account.erasure_cancelled',
    ]);
    expect((await call('DELETE', 'good-a-stepup')).status).toBe(HTTP_NOT_FOUND);
    const again = await call('POST', 'good-a-stepup');
    expect(again.status).toBe(HTTP_ACCEPTED);
    const all = await rows(userA);
    expect(all.map((r) => r.state)).toEqual(['cancelled', 'pending']);
  });

  it('7: the role cannot write grace_until, requested_at, state beyond the grant, or delete', async () => {
    const [open] = (await rows(userA)).slice(-1);
    const statements = [
      "UPDATE registry.erasure_request SET grace_until = now() WHERE state = 'pending'",
      "UPDATE registry.erasure_request SET requested_at = now() WHERE state = 'pending'",
      "UPDATE registry.erasure_request SET attempts = 9 WHERE state = 'pending'",
      "UPDATE registry.erasure_request SET user_id = '" + userB + "' WHERE state = 'pending'",
      'DELETE FROM registry.erasure_request',
      `INSERT INTO registry.erasure_request (id, user_id, reauth_at, grace_until)
         VALUES ('${ulid()}', '${userB}', now(), now())`,
    ];
    for (const sql of statements) {
      await asRole('platform_api_erasure', open?.user_id ?? userA, async (c) => {
        await expect(c.query(sql), sql).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
      });
    }
    // The CHECK holds even for the table owner: a grace shorter than 14 days cannot be stored.
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.user_id', $1, true)", [userB]);
      await expect(
        c.query(
          `INSERT INTO registry.erasure_request (id, user_id, reauth_at, grace_until)
           VALUES ($1, $2, now(), clock_timestamp() + interval '1 day')`,
          [ulid(), userB],
        ),
      ).rejects.toMatchObject({ code: PG_CHECK_VIOLATION });
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
    // It may append only its two event types, as trust user, source platform-api.
    await asRole('platform_api_erasure', userA, async (c) => {
      const insert = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust, payload)
        VALUES ($1, $2, $3, now(), $4, $5, '{}')`;
      for (const args of [
        ['account.approved', 'platform-api', 'user'],
        ['account.erasure_requested', 'platform-api', 'system'],
        ['account.erasure_requested', 'other', 'user'],
      ]) {
        await c.query('SAVEPOINT s');
        await expect(c.query(insert, [ulid(), userA, ...args])).rejects.toMatchObject({
          code: PG_INSUFFICIENT_PRIVILEGE,
        });
        await c.query('ROLLBACK TO s');
      }
    });
  });

  it('8: a body that names grace_until, user_id or any field is refused, not used', async () => {
    const forged = [{ grace_until: '2020-01-01T00:00:00Z' }, { user_id: userB }, { state: 'done' }];
    for (const extra of forged) {
      const res = await call('POST', 'good-c-stepup', extra);
      expect(res.status).toBe(HTTP_BAD_REQUEST);
    }
    expect(await rows(userC)).toEqual([]);
    expect(await rows(userB)).toEqual([]);
    // The request is filed for the token's user whatever a query string says.
    const res = await fetch(`${base}/v1/account/erasure?user_id=${userB}`, {
      method: 'POST',
      headers: { authorization: 'Bearer good-c-stepup' },
    });
    expect(res.status).toBe(HTTP_ACCEPTED);
    expect(await rows(userB)).toEqual([]);
    expect(await rows(userC)).toHaveLength(1);
  });

  it('9: fails closed with 503 and no row when the role cannot be assumed', async () => {
    const failing = createPool(databaseUrl ?? '');
    const connect = failing.connect.bind(failing) as () => Promise<pg.PoolClient>;
    (failing as unknown as { connect: unknown }).connect = async () => {
      const client = await connect();
      const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
      (client as unknown as { query: unknown }).query = (text: unknown, ...rest: unknown[]) =>
        query(
          typeof text === 'string'
            ? text.replace('platform_api_erasure', 'platform_api_erasure_missing')
            : text,
          ...rest,
        );
      return client;
    };
    const srv = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier,
        userDirectory: stubDirectory(
          { a: userA, b: userB, c: userC, d: userD, e: userE, f: userF },
          userA,
        ),
        agents: stubAgents(() => ({})),
        pool: failing,
        webOrigin: 'https://app.example',
      }),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/v1/account/erasure`, {
        method: 'POST',
        headers: { authorization: 'Bearer good-d-stepup' },
      });
      expect(res.status).toBe(503);
      expect(((await res.json()) as { code: string }).code).toBe('erasure_unavailable');
    } finally {
      await srv.close();
      await failing.end();
    }
    expect(await rows(userD)).toEqual([]);
    expect(await events(userD)).toEqual([]);
  });

  it('two simultaneous requests file one row and one event: one 202, one 409 (double POST)', async () => {
    const both = await Promise.all([call('POST', 'good-f-stepup'), call('POST', 'good-f-stepup')]);
    expect(both.map((r) => r.status).sort()).toEqual([HTTP_ACCEPTED, HTTP_CONFLICT]);
    const loser = both.find((r) => r.status === HTTP_CONFLICT);
    expect(((await loser?.json()) as { code: string }).code).toBe('erasure_pending');
    const winner = (await both.find((r) => r.status === HTTP_ACCEPTED)?.json()) as { id: string };
    const all = await rows(userF);
    expect(all.map((r) => [r.id, r.state])).toEqual([[winner.id, 'pending']]);
    expect((await events(userF)).map((e) => e.type)).toEqual(['account.erasure_requested']);
  });

  it('limits one user to five requests an hour with 429 and Retry-After', async () => {
    for (let i = 0; i < ERASURE_HOURLY_LIMIT; i += 1) {
      expect((await call('POST', 'good-b-stepup')).status).toBe(HTTP_ACCEPTED);
      expect((await call('DELETE', 'good-b-stepup')).status).toBe(HTTP_OK);
    }
    const res = await call('POST', 'good-b-stepup');
    expect(res.status).toBe(HTTP_TOO_MANY);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await rows(userB)).toHaveLength(ERASURE_HOURLY_LIMIT);
  });
});

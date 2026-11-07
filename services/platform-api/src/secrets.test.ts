import { randomUUID } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { SecretSummary } from '@magnet/api-contract/secrets';
import type { UserSecretRow } from '@magnet/db';
import type { UserSecrets } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const PG_UNIQUE_VIOLATION = '23505';
const USER = ulid();
const OTHER = ulid();
/** Obviously fake; it must never show up in a response or a log line. */
const FAKE_VALUE = 'fake-value-do-not-leak-7f3a9c';
const CREATE = { name: 'github', host: 'api.github.com', scheme: 'bearer', value: FAKE_VALUE };
const NONE = { rows: [], rowCount: 0 };

/** In-memory runtime.user_secret that rolls back to its state at BEGIN, as Postgres would. */
interface FakeDb {
  rows: UserSecretRow[];
}

function row(userId: string, over: Partial<UserSecretRow>): UserSecretRow {
  const now = new Date();
  return {
    id: randomUUID(),
    user_id: userId,
    name: 'pending-one',
    host: 'pending.example.com',
    scheme: 'bearer',
    header: null,
    username: null,
    status: 'pending',
    reason: null,
    requested_by_agent: null,
    task_id: null,
    created_at: now,
    updated_at: now,
    set_at: null,
    ...over,
  };
}

const answer = <T>(rows: T[]) => Promise.resolve({ rows, rowCount: rows.length });

/** INSERT of a pending row: params are user, name, host, scheme, header, username, ... task. */
function insertRow(db: FakeDb, p: string[]) {
  const [userId = '', name = '', host = '', scheme = '', header = null, username = null] = p;
  const clash = db.rows.some(
    (r) => r.user_id === userId && (r.name === name || (r.host === host && r.status !== 'revoked')),
  );
  if (clash)
    return Promise.reject(Object.assign(new Error('unique'), { code: PG_UNIQUE_VIOLATION }));
  const made = row(userId, {
    ...{ name, host, header, username },
    scheme: scheme as UserSecretRow['scheme'],
    task_id: p[8] ?? null,
  });
  db.rows.push(made);
  return answer([made]);
}

/** UPDATE of a status: the SQL of each helper tells which transition it is. */
function updateRow(db: FakeDb, sql: string, p: string[]) {
  const mine = db.rows.find((r) => r.user_id === p[0] && r.id === p[1]);
  const toRevoked = sql.includes("status = 'revoked'");
  const allowed = toRevoked
    ? mine?.status !== 'revoked'
    : mine?.status === (sql.includes("status = 'pending'") ? 'pending' : 'set');
  if (mine === undefined || !allowed) return answer([]);
  mine.status = toRevoked ? 'revoked' : 'set';
  if (!toRevoked) mine.set_at = new Date();
  return answer([mine]);
}

/** DELETE of a revoked row by id: the role's policy lets nothing else go. */
function deleteRow(db: FakeDb, p: string[]) {
  const gone = db.rows.filter((r) => r.id === p[0] && r.status === 'revoked');
  db.rows = db.rows.filter((r) => !gone.includes(r));
  return answer(gone.map((r) => ({ id: r.id })));
}

/** A pool whose clients answer the user_secret SQL from `db`. */
function fakePool(db: FakeDb): pg.Pool {
  const connect = () => {
    let snapshot: UserSecretRow[] = [];
    const query = vi.fn((sql: string, p: string[] = []) => {
      if (sql === 'BEGIN') snapshot = db.rows.map((r) => ({ ...r }));
      if (sql === 'ROLLBACK') db.rows = snapshot;
      if (!sql.includes('runtime.user_secret')) return Promise.resolve(NONE);
      if (sql.startsWith('INSERT')) return insertRow(db, p);
      if (sql.startsWith('UPDATE')) return updateRow(db, sql, p);
      if (sql.startsWith('DELETE')) return deleteRow(db, p);
      const mine = db.rows.filter((r) => r.user_id === p[0]);
      return answer(sql.includes('FOR UPDATE') ? mine.filter((r) => r.id === p[1]) : mine);
    });
    return Promise.resolve({ query, release: vi.fn() });
  };
  return { connect } as unknown as pg.Pool;
}

const db: FakeDb = { rows: [] };
const putSecret = vi.fn();
const deleteSecret = vi.fn();
const userSecrets = { putSecret, deleteSecret } as unknown as Client<typeof UserSecrets>;
const logLines: string[] = [];
let server: HttpServer;
let base: string;

function start(secrets: Client<typeof UserSecrets> | undefined): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'trace', { write: (line: string) => void logLines.push(line) }),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER, b: OTHER }, USER),
      agents: {} as never,
      pool: fakePool(db),
      userSecrets: secrets,
      webOrigin: 'https://app.example',
    }),
  });
}

const call = (method: string, path: string, body?: unknown, token = 'good-a'): Promise<Response> =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
const seed = (userId: string, over: Partial<UserSecretRow> = {}): UserSecretRow => {
  const made = row(userId, over);
  db.rows.push(made);
  return made;
};

beforeAll(async () => {
  server = await start(userSecrets);
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  db.rows = [];
  logLines.length = 0;
  putSecret.mockReset().mockResolvedValue({});
  deleteSecret.mockReset().mockResolvedValue({});
});

describe('GET /v1/secrets', () => {
  it('lists only the caller rows and filters by status and task', async () => {
    const mine = seed(USER, { name: 'a', host: 'a.example.com', task_id: 'T1' });
    seed(USER, { name: 'b', host: 'b.example.com', status: 'set' });
    seed(OTHER, { name: 'c', host: 'c.example.com' });
    const all = (await (await call('GET', '/v1/secrets')).json()) as unknown[];
    expect(all.map((s) => SecretSummary.parse(s).name)).toEqual(['a', 'b']);
    const pending = await (await call('GET', '/v1/secrets?status=pending&taskId=T1')).json();
    expect(pending).toEqual([expect.objectContaining({ id: mine.id, status: 'pending' })]);
    expect(JSON.stringify(all)).not.toContain('value');
  });

  it('answers 400 for an unknown status', async () => {
    expect((await call('GET', '/v1/secrets?status=nope')).status).toBe(HTTP_BAD_REQUEST);
  });
});

describe('POST /v1/secrets', () => {
  it('stores the value through the gateway and keeps a set row without it', async () => {
    const res = await call('POST', '/v1/secrets', CREATE);
    expect(res.status).toBe(HTTP_CREATED);
    const text = await res.text();
    expect(SecretSummary.parse(JSON.parse(text))).toMatchObject({ name: 'github', status: 'set' });
    expect(text).not.toContain(FAKE_VALUE);
    expect(putSecret).toHaveBeenCalledWith({
      ...{ userId: USER, name: 'github', host: 'api.github.com', scheme: 'bearer' },
      header: '',
      username: '',
      value: FAKE_VALUE,
    });
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]).toMatchObject({ status: 'set' });
    expect(JSON.stringify(db.rows)).not.toContain(FAKE_VALUE);
  });

  it('rolls the row back and answers a fixed 502 when the gateway fails', async () => {
    putSecret.mockRejectedValue(new ConnectError(`boom ${FAKE_VALUE}`, Code.Internal));
    const res = await call('POST', '/v1/secrets', CREATE);
    expect(res.status).toBe(HTTP_BAD_GATEWAY);
    expect(await res.json()).toMatchObject({ code: 'bad_gateway' });
    expect(db.rows).toEqual([]);
  });

  it('answers 409 when the gateway says AlreadyExists, and rolls back', async () => {
    putSecret.mockRejectedValue(new ConnectError('host in use', Code.AlreadyExists));
    const res = await call('POST', '/v1/secrets', CREATE);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'secret_conflict' });
    expect(db.rows).toEqual([]);
  });

  it('answers 409 for a taken name, a taken host and the name of a revoked secret', async () => {
    seed(USER, { name: 'github', host: 'other.example.com', status: 'revoked' });
    seed(USER, { name: 'x', host: 'api.github.com' });
    for (const body of [
      CREATE,
      { ...CREATE, name: 'fresh' },
      { ...CREATE, host: 'ok.example.com' },
    ]) {
      const res = await call('POST', '/v1/secrets', body);
      expect(res.status).toBe(HTTP_CONFLICT);
      expect(await res.json()).toMatchObject({ code: 'secret_conflict' });
    }
    expect(putSecret).not.toHaveBeenCalled();
  });

  it('answers 503 without a UserSecrets client', async () => {
    const bare = await start(undefined);
    const res = await fetch(`http://127.0.0.1:${bare.port}/v1/secrets`, {
      method: 'POST',
      headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
      body: JSON.stringify(CREATE),
    });
    await bare.close();
    expect(res.status).toBe(HTTP_UNAVAILABLE);
  });

  it.each([
    ['missing value', { ...CREATE, value: undefined }],
    ['empty value', { ...CREATE, value: '' }],
    ['bad name', { ...CREATE, name: 'Bad Name' }],
    ['bad host', { ...CREATE, host: 'https://x.example.com:8080' }],
    ['header with bearer', { ...CREATE, header: 'x-key' }],
    ['basic without username', { ...CREATE, scheme: 'basic' }],
    ['extra key', { ...CREATE, extra: 1 }],
    ['not JSON', `{"value":"${FAKE_VALUE}`],
  ])('answers 400 for %s without echoing the value', async (_, body) => {
    const res = await call('POST', '/v1/secrets', body);
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(await res.text()).not.toContain(FAKE_VALUE);
    expect(putSecret).not.toHaveBeenCalled();
    expect(db.rows).toEqual([]);
  });
});

describe('PUT /v1/secrets/:id/value', () => {
  it('fills a pending request with the row metadata and marks it set', async () => {
    const pending = seed(USER, {
      ...{ name: 'jira', host: 'jira.example.com', scheme: 'basic', username: 'bot' },
    });
    const res = await call('PUT', `/v1/secrets/${pending.id}/value`, { value: FAKE_VALUE });
    expect(res.status).toBe(HTTP_OK);
    const text = await res.text();
    expect(SecretSummary.parse(JSON.parse(text))).toMatchObject({ id: pending.id, status: 'set' });
    expect(JSON.parse(text).setAt).not.toBeNull();
    expect(text).not.toContain(FAKE_VALUE);
    expect(putSecret).toHaveBeenCalledWith({
      ...{ userId: USER, name: 'jira', host: 'jira.example.com', scheme: 'basic' },
      header: '',
      username: 'bot',
      value: FAKE_VALUE,
    });
    expect(db.rows[0]).toMatchObject({ status: 'set' });
  });

  it('replaces the value of a set secret', async () => {
    const set = seed(USER, { status: 'set', set_at: new Date(0) });
    const res = await call('PUT', `/v1/secrets/${set.id}/value`, { value: FAKE_VALUE });
    expect(res.status).toBe(HTTP_OK);
    expect(putSecret).toHaveBeenCalledTimes(1);
    expect(db.rows[0]?.set_at?.getTime()).toBeGreaterThan(0);
  });

  it('leaves the row pending when the gateway fails', async () => {
    const pending = seed(USER);
    putSecret.mockRejectedValue(new ConnectError(FAKE_VALUE, Code.Unavailable));
    const res = await call('PUT', `/v1/secrets/${pending.id}/value`, { value: FAKE_VALUE });
    expect(res.status).toBe(HTTP_UNAVAILABLE);
    expect(await res.text()).not.toContain(FAKE_VALUE);
    expect(db.rows[0]).toMatchObject({ status: 'pending', set_at: null });
  });

  it('answers 409 for a revoked secret and 404 for another user, unknown or malformed id', async () => {
    const revoked = seed(USER, { name: 'r', host: 'r.example.com', status: 'revoked' });
    const theirs = seed(OTHER, { name: 't', host: 't.example.com' });
    const ids = [revoked.id, theirs.id, randomUUID(), 'not-a-uuid'];
    const statuses = await Promise.all(
      ids.map(async (id) => (await call('PUT', `/v1/secrets/${id}/value`, { value: 'x' })).status),
    );
    expect(statuses).toEqual([HTTP_CONFLICT, HTTP_NOT_FOUND, HTTP_NOT_FOUND, HTTP_NOT_FOUND]);
    expect(putSecret).not.toHaveBeenCalled();
    expect(db.rows.find((r) => r.id === theirs.id)).toMatchObject({ status: 'pending' });
  });

  it.each([
    ['missing value', {}],
    ['empty value', { value: '' }],
    ['extra key', { value: FAKE_VALUE, name: 'x' }],
    ['not JSON', FAKE_VALUE],
  ])('answers 400 for %s', async (_, body) => {
    const pending = seed(USER);
    const res = await call('PUT', `/v1/secrets/${pending.id}/value`, body);
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(await res.text()).not.toContain(FAKE_VALUE);
    expect(putSecret).not.toHaveBeenCalled();
  });
});

describe('DELETE /v1/secrets/:id', () => {
  it('removes the value from the gateway and marks the row revoked, idempotently', async () => {
    const set = seed(USER, { name: 'gone', status: 'set' });
    expect((await call('DELETE', `/v1/secrets/${set.id}`)).status).toBe(HTTP_NO_CONTENT);
    expect(deleteSecret).toHaveBeenCalledWith({ userId: USER, name: 'gone' });
    expect(db.rows[0]).toMatchObject({ status: 'revoked' });
    expect((await call('DELETE', `/v1/secrets/${set.id}`)).status).toBe(HTTP_NO_CONTENT);
    expect(deleteSecret).toHaveBeenCalledTimes(1);
  });

  it('keeps the row when the gateway fails and answers 404 for another user or unknown id', async () => {
    const set = seed(USER, { status: 'set' });
    const theirs = seed(OTHER, { name: 't', host: 't.example.com', status: 'set' });
    deleteSecret.mockRejectedValueOnce(new ConnectError('down', Code.Unavailable));
    expect((await call('DELETE', `/v1/secrets/${set.id}`)).status).toBe(HTTP_UNAVAILABLE);
    expect(db.rows[0]).toMatchObject({ status: 'set' });
    for (const id of [theirs.id, randomUUID(), 'nope']) {
      expect((await call('DELETE', `/v1/secrets/${id}`)).status).toBe(HTTP_NOT_FOUND);
    }
    expect(db.rows[1]).toMatchObject({ status: 'set' });
  });
});

describe('DELETE /v1/secrets/:id/record', () => {
  it('deletes a revoked row without calling the gateway, then answers 404', async () => {
    const revoked = seed(USER, { name: 'gone', status: 'revoked' });
    const kept = seed(USER, { name: 'kept', host: 'k.example.com', status: 'set' });
    const res = await call('DELETE', `/v1/secrets/${revoked.id}/record`);
    expect(res.status).toBe(HTTP_NO_CONTENT);
    expect(await res.text()).toBe('');
    expect(db.rows).toEqual([kept]);
    expect(deleteSecret).not.toHaveBeenCalled();
    expect(putSecret).not.toHaveBeenCalled();
    expect((await call('DELETE', `/v1/secrets/${revoked.id}/record`)).status).toBe(HTTP_NOT_FOUND);
  });

  it('answers 409 secret_not_revoked for a set or pending row and keeps it', async () => {
    const set = seed(USER, { name: 's', host: 's.example.com', status: 'set' });
    const pending = seed(USER, { name: 'p', host: 'p.example.com' });
    for (const id of [set.id, pending.id]) {
      const res = await call('DELETE', `/v1/secrets/${id}/record`);
      expect(res.status).toBe(HTTP_CONFLICT);
      expect(await res.json()).toMatchObject({ code: 'secret_not_revoked' });
    }
    expect(db.rows).toHaveLength(2);
  });

  it('answers 404 for another user, an unknown or a malformed id', async () => {
    const theirs = seed(OTHER, { name: 't', host: 't.example.com', status: 'revoked' });
    for (const id of [theirs.id, randomUUID(), 'nope']) {
      const res = await call('DELETE', `/v1/secrets/${id}/record`);
      expect(res.status).toBe(HTTP_NOT_FOUND);
      expect(await res.json()).toMatchObject({ code: 'unknown_secret' });
    }
    expect(db.rows).toEqual([theirs]);
  });
});

describe('routing and logging', () => {
  it('serves only the four routes, behind authentication', async () => {
    expect((await call('PATCH', '/v1/secrets', {})).status).toBe(HTTP_NOT_FOUND);
    expect((await call('GET', `/v1/secrets/${randomUUID()}`)).status).toBe(HTTP_NOT_FOUND);
    expect((await call('POST', '/v1/secrets', CREATE, 'bad')).status).toBe(401);
    expect(putSecret).not.toHaveBeenCalled();
  });

  it('never logs the value, not even when the gateway error carries it', async () => {
    putSecret.mockRejectedValue(new ConnectError(`rejected ${FAKE_VALUE}`, Code.Internal));
    await call('POST', '/v1/secrets', CREATE);
    const pending = seed(USER, { name: 'p', host: 'p.example.com' });
    putSecret.mockRejectedValue(new Error(`socket ${FAKE_VALUE}`));
    await call('PUT', `/v1/secrets/${pending.id}/value`, { value: FAKE_VALUE });
    await call('POST', '/v1/secrets', `{"value":"${FAKE_VALUE}`);
    expect(putSecret).toHaveBeenCalledTimes(2);
    expect(logLines.join('\n')).not.toContain(FAKE_VALUE);
  });
});

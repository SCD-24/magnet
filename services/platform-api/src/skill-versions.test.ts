import { SkillVersionList } from '@magnet/api-contract';
import { ENGINEERING_SKILL_KEYS } from '@magnet/api-contract/skills';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { admin, agents } from './agent-create-harness.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const USER = ulid();
const V1 = { name: 'Code review', description: 'Review a diff.', instructions: 'Review it.' };
const V2 = { ...V1, instructions: 'Review it strictly.' };
const NONE = { rows: [], rowCount: 0 };

interface Version {
  key: string;
  version: number;
  name: string;
  description: string;
  instructions: string;
  origin: string;
  createdAt: Date;
}

/** In-memory runtime.user_skills (live keys) and runtime.skill_version of one user. */
interface FakeDb {
  live: Map<string, boolean>;
  versions: Version[];
}

const rowsOf = <T>(rows: T[]) => Promise.resolve({ rows, rowCount: rows.length });
const done = (rowCount: number) => Promise.resolve({ rows: [], rowCount });

function versionQuery(db: FakeDb, sql: string, p: unknown[]) {
  const key = p[1] as string;
  if (sql.startsWith('INSERT')) {
    const last = db.versions.filter((v) => v.key === key).length;
    const [, , name, description, instructions, origin] = p as string[];
    const row = { key, version: last + 1, name, description, instructions, origin } as Version;
    db.versions.push({ ...row, createdAt: new Date(0) });
    return rowsOf([row]);
  }
  const mine = db.versions.filter((v) => v.key === (p[0] as string));
  if (sql.includes('ORDER BY')) return rowsOf([...mine].sort((a, b) => b.version - a.version));
  return rowsOf(mine.filter((v) => v.version === p[1]));
}

function skillQuery(db: FakeDb, sql: string, p: unknown[]) {
  const key = p[1] as string;
  if (sql.includes('count(*)')) return rowsOf([{ n: 0 }]);
  if (sql.startsWith('INSERT')) {
    if (!sql.includes('DO UPDATE') && db.live.has(key)) return done(0);
    db.live.set(key, sql.includes('DO UPDATE'));
    return done(1);
  }
  if (sql.startsWith('UPDATE')) return done(db.live.get(key) === false ? 1 : 0);
  if (sql.includes('key = $2')) return done(db.live.delete(key) ? 1 : 0);
  const keep = (p[1] ?? []) as string[];
  const gone = [...db.live]
    .filter(([k, builtin]) => builtin && !keep.includes(k))
    .map(([k]) => ({ key: k }));
  for (const { key: k } of gone) db.live.delete(k);
  return rowsOf(gone);
}

function fakePool(db: FakeDb): pg.Pool {
  const query = vi.fn((sql: string, p: unknown[] = []) => {
    if (sql.includes('runtime.skill_version')) return versionQuery(db, sql, p);
    if (sql.includes('runtime.user_skills')) return skillQuery(db, sql, p);
    return Promise.resolve(NONE);
  });
  return { connect: () => Promise.resolve({ query, release: vi.fn() }) } as unknown as pg.Pool;
}

const db: FakeDb = { live: new Map(), versions: [] };
let server: HttpServer;
let flagOnServer: HttpServer;
let base: string;

const call = (method: string, path: string, body?: unknown, origin = base): Promise<Response> =>
  fetch(`${origin}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const versions = async (key = 'code-review') =>
  SkillVersionList.parse(await (await call('GET', `/v1/me/skills/${key}/versions`)).json())
    .versions;
const rollback = (version: unknown, key = 'code-review') =>
  call('POST', `/v1/me/skills/${key}/rollback`, { version });

const start = (nativeDevelopment: boolean): Promise<HttpServer> =>
  startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER }, USER),
      agents,
      agentAdmin: admin,
      pool: fakePool(db),
      webOrigin: 'https://app.example',
      nativeDevelopment,
    }),
  });

beforeAll(async () => {
  [server, flagOnServer] = await Promise.all([start(false), start(true)]);
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => Promise.all([server.close(), flagOnServer.close()]));
beforeEach(() => {
  db.live.clear();
  db.versions = [];
});

describe('skill version routes', () => {
  it('appends v1 on create, v2 on edit, and lists newest first', async () => {
    expect((await call('POST', '/v1/me/skills', V1)).status).toBe(HTTP_CREATED);
    expect((await call('PUT', '/v1/me/skills/code-review', V2)).status).toBe(HTTP_OK);
    const listed = await versions();
    expect(listed.map((v) => [v.version, v.origin])).toEqual([
      [2, 'user'],
      [1, 'user'],
    ]);
    expect(listed[1]).toMatchObject(V1);
  });

  it('rolls back to v1 by appending v3 with its text and origin rollback', async () => {
    await call('POST', '/v1/me/skills', V1);
    await call('PUT', '/v1/me/skills/code-review', V2);
    expect((await rollback(1)).status).toBe(HTTP_OK);
    const [head] = await versions();
    expect(head).toMatchObject({ version: 3, origin: 'rollback', ...V1 });
  });

  it('appends a reset version with the default text for a built-in, on DELETE and :reset', async () => {
    const override = { name: 'research', description: 'x', instructions: 'y' };
    await call('PUT', '/v1/me/skills/web-research', override);
    await call('DELETE', '/v1/me/skills/web-research');
    await call('PUT', '/v1/me/skills/web-research', override);
    await call('POST', '/v1/me/skills:reset');
    expect((await versions('web-research')).map((v) => v.origin)).toEqual([
      'reset',
      'user',
      'reset',
      'user',
    ]);
  });

  it('keeps history readable after a custom skill is deleted; rollback then answers 409', async () => {
    await call('POST', '/v1/me/skills', V1);
    expect((await call('DELETE', '/v1/me/skills/code-review')).status).toBe(HTTP_NO_CONTENT);
    expect(await versions()).toHaveLength(1);
    expect((await rollback(1)).status).toBe(HTTP_CONFLICT);
    expect(await versions()).toHaveLength(1);
  });

  it('answers 404 for a key that never existed and for an unknown version', async () => {
    expect((await call('GET', '/v1/me/skills/ghost/versions')).status).toBe(HTTP_NOT_FOUND);
    expect((await call('GET', '/v1/me/skills/Not%20A%20Key/versions')).status).toBe(HTTP_NOT_FOUND);
    await call('POST', '/v1/me/skills', V1);
    expect((await rollback(99)).status).toBe(HTTP_NOT_FOUND);
    expect((await rollback(1, 'ghost')).status).toBe(HTTP_NOT_FOUND);
  });

  it.each([0, -1, 1.5, '1', null])('answers 400 for the malformed version %j', async (bad) => {
    expect((await rollback(bad)).status).toBe(HTTP_BAD_REQUEST);
  });
});

describe.each(['dev-workflow', ENGINEERING_SKILL_KEYS[0]])('hidden skill key %s', (key) => {
  const answer = async (res: Response) => ({ status: res.status, body: await res.json() });
  const seed = () =>
    db.versions.push({ key, version: 1, origin: 'user', createdAt: new Date(0), ...V1 });

  it('lists versions exactly as for an unknown key while the flag is off', async () => {
    seed();
    const unknown = await answer(await call('GET', '/v1/me/skills/ghost/versions'));
    expect(unknown.status).toBe(HTTP_NOT_FOUND);
    expect(await answer(await call('GET', `/v1/me/skills/${key}/versions`))).toEqual(unknown);
  });

  it.each([1, 99, 'bad', 'x'.repeat(300)])(
    'answers a rollback to %j exactly as for an unknown key and writes nothing',
    async (version) => {
      seed();
      const unknown = await answer(await rollback(version, 'ghost'));
      expect(await answer(await rollback(version, key))).toEqual(unknown);
      expect(db.versions).toHaveLength(1);
      expect(db.live.size).toBe(0);
    },
  );

  it('keeps its override on :reset while the flag is off, and resets it while on', async () => {
    const on = `http://127.0.0.1:${flagOnServer.port}`;
    await call('PUT', `/v1/me/skills/${key}`, V1, on);
    await call('PUT', '/v1/me/skills/web-research', V1);
    expect((await call('POST', '/v1/me/skills:reset')).status).toBe(HTTP_NO_CONTENT);
    expect([...db.live.keys()]).toEqual([key]);
    const origins = () => db.versions.filter((v) => v.key === key).map((v) => v.origin);
    expect(origins()).toEqual(['user']);
    await call('POST', '/v1/me/skills:reset', undefined, on);
    expect(db.live.size).toBe(0);
    expect(origins()).toEqual(['user', 'reset']);
  });

  it('lists and rolls back while the flag is on', async () => {
    seed();
    const on = `http://127.0.0.1:${flagOnServer.port}`;
    const path = `/v1/me/skills/${key}`;
    expect((await call('GET', `${path}/versions`, undefined, on)).status).toBe(HTTP_OK);
    expect((await call('POST', `${path}/rollback`, { version: 1 }, on)).status).toBe(HTTP_OK);
    expect(db.versions.map((v) => v.origin)).toEqual(['user', 'rollback']);
  });
});

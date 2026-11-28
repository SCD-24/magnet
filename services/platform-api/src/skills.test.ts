import { Code, ConnectError } from '@connectrpc/connect';
import {
  AgentSkillList,
  BUILTIN_SKILLS,
  BUILTIN_SKILL_KEYS,
  DEV_SKILL_KEYS,
  ENGINEERING_SKILL_KEYS,
  MAX_CUSTOM_SKILLS,
  NATIVE_DEVELOPMENT_SKILL_KEYS,
  Skill,
  SkillList,
  skillKeyFromName,
} from '@magnet/api-contract/skills';
import type { BuiltinSkill } from '@magnet/api-contract/skills';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT, admin, agents, getAgent, registryAgent } from './agent-create-harness.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const USER = ulid();
const TEXTS = { name: 'Code review', description: 'Review a diff.', instructions: 'Review it.' };
const OVERRIDE = { name: 'research', description: 'Look it up.', instructions: 'Cite sources.' };
const NONE = { rows: [], rowCount: 0 };
/** The built-in keys listed while NATIVE_DEVELOPMENT is off: no gated key. */
const VISIBLE_KEYS = BUILTIN_SKILL_KEYS.filter(
  (key) => !(NATIVE_DEVELOPMENT_SKILL_KEYS as readonly string[]).includes(key),
);

/** A built-in as the list route returns it, before any override or default of the user. */
const listedBuiltin = (i: number): Skill => {
  const { key, name, description, instructions } = BUILTIN_SKILLS[i] as BuiltinSkill;
  return {
    key,
    builtin: true,
    customized: false,
    name,
    description,
    instructions,
    defaultEnabled: true,
  };
};

interface Row {
  key: string;
  builtin: boolean;
  name: string;
  description: string;
  instructions: string;
  seq: number;
}

/** One runtime.skill_setting row as @magnet/db reads it; `agent_id` null for a user default. */
interface Setting {
  agent_id: string | null;
  skill_key: string;
  enabled: boolean;
  source: string;
}

/** In-memory runtime.user_skills and runtime.skill_setting of one user. */
interface FakeDb {
  skills: Map<string, Row>;
  /** Setting rows by `<agent id, or empty for a default>/<key>`. */
  settings: Map<string, Setting>;
}

const done = (rowCount: number) => Promise.resolve({ rows: [], rowCount });
const rowsOf = <T>(rows: T[]) => Promise.resolve({ rows, rowCount: rows.length });

/** Answers the user_skills statements of the skill routes by their distinctive clauses. */
function skillQuery(db: FakeDb, sql: string, p: unknown[], seq: () => number) {
  const key = p[1] as string;
  const sorted = () => [...db.skills.values()].sort((a, b) => a.seq - b.seq);
  const texts = { name: p[2] as string, description: p[3] as string, instructions: p[4] as string };
  if (sql.startsWith('SELECT key')) return rowsOf(sorted());
  if (sql.includes('count(*)')) return rowsOf([{ n: sorted().filter((r) => !r.builtin).length }]);
  if (sql.startsWith('INSERT')) {
    const builtin = sql.includes('DO UPDATE');
    if (!builtin && db.skills.has(key)) return done(0);
    db.skills.set(key, { key, builtin, ...texts, seq: seq() });
    return done(1);
  }
  if (sql.startsWith('UPDATE')) {
    const row = db.skills.get(key);
    if (row === undefined || row.builtin) return done(0);
    db.skills.set(key, { ...row, ...texts, seq: seq() });
    return done(1);
  }
  if (sql.includes('key = $2')) return done(db.skills.delete(key) ? 1 : 0);
  for (const r of sorted()) if (r.builtin) db.skills.delete(r.key);
  return done(0);
}

const settingId = (agent: string | null, key: string) => `${agent ?? ''}/${key}`;

/** Answers the runtime.skill_setting statements of @magnet/db by their distinctive clauses. */
function settingQuery(db: FakeDb, sql: string, p: unknown[]) {
  if (sql.startsWith('SELECT')) {
    const agent = p[1] as string | null;
    const rows = [...db.settings.values()].filter(
      (r) => r.agent_id === null || r.agent_id === agent,
    );
    return rowsOf(rows);
  }
  if (sql.startsWith('INSERT')) {
    const isDefault = sql.includes('NULL, $2');
    const [agent, key, enabled] = (isDefault ? [null, ...p.slice(1)] : p.slice(1)) as [
      string | null,
      string,
      boolean,
    ];
    db.settings.set(settingId(agent, key), {
      agent_id: agent,
      skill_key: key,
      enabled,
      source: 'user',
    });
    return done(1);
  }
  if (sql.includes('skill_key = $3'))
    return done(db.settings.delete(settingId(p[1] as string, p[2] as string)) ? 1 : 0);
  const key = p[1] as string;
  if (sql.includes('agent_id IS NULL'))
    return done(db.settings.delete(settingId(null, key)) ? 1 : 0);
  for (const [id, r] of db.settings) if (r.skill_key === key) db.settings.delete(id);
  return done(0);
}

/** A pool whose clients answer the skill SQL from `db`; anything else gets no rows. */
function fakePool(db: FakeDb): pg.Pool {
  let n = 0;
  const query = vi.fn((sql: string, p: unknown[] = []) => {
    if (sql.includes('runtime.skill_setting')) return settingQuery(db, sql, p);
    if (sql.includes('runtime.user_skills')) return skillQuery(db, sql, p, () => ++n);
    return Promise.resolve(NONE);
  });
  const connect = () => Promise.resolve({ query, release: vi.fn() });
  return { connect } as unknown as pg.Pool;
}

const db: FakeDb = { skills: new Map(), settings: new Map() };
let server: HttpServer;
let base: string;

const call = (method: string, path: string, body?: unknown): Promise<Response> =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
const me = (path = ''): string => `/v1/me/skills${path}`;
const ofAgent = (path = '', agent = AGENT): string => `/v1/agents/${agent}/skills${path}`;
const list = async (): Promise<Skill[]> =>
  SkillList.parse(await (await call('GET', me())).json()).skills;
const agentList = async () =>
  AgentSkillList.parse(await (await call('GET', ofAgent())).json()).skills;
const addCustom = async (texts: object = TEXTS): Promise<Skill> =>
  Skill.parse(await (await call('POST', me(), texts)).json());

/** Starts the routes on a free port, with NATIVE_DEVELOPMENT on or off. */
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
  server = await start(false);
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  db.skills.clear();
  db.settings.clear();
  getAgent.mockReset().mockResolvedValue({ ...registryAgent, tools: [] });
});

describe('skill routes', () => {
  it('lists the built-in skills with their defaults', async () => {
    const skills = await list();
    expect(skills.map((s) => s.key)).toEqual(VISIBLE_KEYS);
    expect(skills[0]).toEqual(listedBuiltin(0));
  });

  it('overrides a built-in on PUT and resets it on DELETE (idempotent)', async () => {
    const res = await call('PUT', me('/web-research'), OVERRIDE);
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toMatchObject({ key: 'web-research', customized: true, ...OVERRIDE });
    expect((await list()).find((s) => s.key === 'web-research')).toMatchObject(OVERRIDE);
    expect((await call('DELETE', me('/web-research'))).status).toBe(HTTP_NO_CONTENT);
    expect((await call('DELETE', me('/web-research'))).status).toBe(HTTP_NO_CONTENT);
    expect((await list()).find((s) => s.key === 'web-research')).toEqual(listedBuiltin(2));
  });

  it('adds, edits and removes a custom skill keyed by its name, after the built-ins', async () => {
    const res = await call('POST', me(), TEXTS);
    expect(res.status).toBe(HTTP_CREATED);
    const made = Skill.parse(await res.json());
    expect(made).toEqual({ key: 'code-review', builtin: false, customized: false, ...TEXTS });
    const edited = { ...TEXTS, instructions: 'Review it strictly.' };
    expect(await (await call('PUT', me('/code-review'), edited)).json()).toMatchObject(edited);
    expect((await list()).map((s) => s.key)).toEqual([...VISIBLE_KEYS, 'code-review']);
    expect((await call('DELETE', me('/code-review'))).status).toBe(HTTP_NO_CONTENT);
    expect((await call('DELETE', me('/code-review'))).status).toBe(HTTP_NOT_FOUND);
    expect((await call('PUT', me('/code-review'), TEXTS)).status).toBe(HTTP_NOT_FOUND);
  });

  it('answers 201 for a 500-character description', async () => {
    const texts = { ...TEXTS, description: 'd'.repeat(500) };
    const res = await call('POST', me(), texts);
    expect(res.status).toBe(HTTP_CREATED);
    expect(await res.json()).toMatchObject(texts);
  });

  it('answers 404 for an unknown or malformed key', async () => {
    expect((await call('PUT', me('/nope'), TEXTS)).status).toBe(HTTP_NOT_FOUND);
    expect((await call('DELETE', me('/Not%20A%20Key'))).status).toBe(HTTP_NOT_FOUND);
  });

  it('answers 409 skill_name_taken when the name maps to an existing key', async () => {
    await addCustom();
    const res = await call('POST', me(), { ...TEXTS, name: 'code review!' });
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'skill_name_taken' });
    expect(db.skills.size).toBe(1);
  });

  it('answers 409 skill_limit once the user has the most custom skills', async () => {
    for (let i = 0; i < MAX_CUSTOM_SKILLS; i++) await addCustom({ ...TEXTS, name: `s${i}` });
    const res = await call('POST', me(), TEXTS);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'skill_limit' });
    expect(db.skills.size).toBe(MAX_CUSTOM_SKILLS);
  });

  it('reset restores every built-in and keeps the custom skills', async () => {
    await call('PUT', me('/web-research'), OVERRIDE);
    const made = await addCustom();
    expect((await call('POST', me(':reset'))).status).toBe(HTTP_NO_CONTENT);
    const skills = await list();
    expect(skills.filter((s) => s.customized)).toEqual([]);
    expect(skills.at(-1)).toEqual({ ...made, defaultEnabled: true });
  });

  it.each([
    ['missing name', { description: 'd', instructions: 'x' }],
    ['empty description', { ...TEXTS, description: '' }],
    ['empty instructions', { ...TEXTS, instructions: '' }],
    ['long name', { ...TEXTS, name: 'n'.repeat(65) }],
    ['long description', { ...TEXTS, description: 'd'.repeat(501) }],
    ['long instructions', { ...TEXTS, instructions: 'i'.repeat(16001) }],
    ['extra key', { ...TEXTS, key: 'x' }],
    ['not JSON', 'x'],
  ])('answers 400 for %s', async (_, body) => {
    const res = await call('POST', me(), body);
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(await res.json()).toMatchObject({ code: 'invalid_body' });
    expect((await call('PUT', me('/web-research'), body)).status).toBe(HTTP_BAD_REQUEST);
    expect(db.skills.size).toBe(0);
  });

  it('answers 400 for a name without a letter or digit', async () => {
    const res = await call('POST', me(), { ...TEXTS, name: '¡¿!' });
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(await res.json()).toMatchObject({ code: 'invalid_body' });
  });
});

describe('agent skill routes', () => {
  it('lists every skill enabled until the user switches one off for the agent', async () => {
    const userRow = (enabled: boolean) => ({
      agent_id: AGENT,
      skill_key: 'web-research',
      enabled,
      source: 'user',
    });
    await addCustom();
    const all = [...VISIBLE_KEYS, 'code-review'];
    expect((await agentList()).map((s) => [s.key, s.enabled])).toEqual(all.map((k) => [k, true]));
    const off = await call('PUT', ofAgent('/web-research'), { enabled: false });
    expect(off.status).toBe(HTTP_OK);
    expect(await off.json()).toMatchObject({ key: 'web-research', enabled: false });
    expect((await agentList()).filter((s) => !s.enabled).map((s) => s.key)).toEqual([
      'web-research',
    ]);
    expect([...db.settings.values()]).toEqual([userRow(false)]);
    const on = await call('PUT', ofAgent('/web-research'), { enabled: true });
    expect(await on.json()).toMatchObject({ enabled: true, source: 'default' });
    expect((await agentList()).every((s) => s.enabled)).toBe(true);
    expect([...db.settings.values()]).toEqual([]);
  });

  it("stores the agent's row only for a value other than the user's default", async () => {
    await call('PUT', me('/web-research/default'), { enabled: false });
    const on = await call('PUT', ofAgent('/web-research'), { enabled: true });
    expect(await on.json()).toMatchObject({ enabled: true, source: 'user' });
    expect(db.settings.get(`${AGENT}/web-research`)).toMatchObject({ enabled: true });
    const off = await call('PUT', ofAgent('/web-research'), { enabled: false });
    expect(await off.json()).toMatchObject({ enabled: false, source: 'default' });
    expect(db.settings.has(`${AGENT}/web-research`)).toBe(false);
  });

  it('drops the skill settings of a removed custom skill', async () => {
    await addCustom();
    await call('PUT', ofAgent('/code-review'), { enabled: false });
    expect(db.settings.size).toBe(1);
    expect((await call('DELETE', me('/code-review'))).status).toBe(HTTP_NO_CONTENT);
    expect(db.settings.size).toBe(0);
  });

  it('answers 404 for an unknown skill and 400 for a bad body or agent id', async () => {
    expect((await call('PUT', ofAgent('/nope'), { enabled: false })).status).toBe(HTTP_NOT_FOUND);
    const bad = await call('PUT', ofAgent('/web-research'), { enabled: 'no' });
    expect(bad.status).toBe(HTTP_BAD_REQUEST);
    expect((await call('GET', ofAgent('', 'not-an-id'))).status).toBe(HTTP_BAD_REQUEST);
    expect(db.settings.size).toBe(0);
  });

  it("answers 404 for another user's agent", async () => {
    getAgent.mockRejectedValue(new ConnectError('no', Code.NotFound));
    expect((await call('GET', ofAgent())).status).toBe(HTTP_NOT_FOUND);
    const put = await call('PUT', ofAgent('/web-research'), { enabled: false });
    expect(put.status).toBe(HTTP_NOT_FOUND);
    expect(db.settings.size).toBe(0);
  });
});

describe('custom skill keys', () => {
  it.each([
    ['Code Review!', 'code-review'],
    ['  --Ops--  ', 'ops'],
    ['x'.repeat(70), 'x'.repeat(64)],
    ['éé', undefined],
  ])('derives %j as %s', (name, key) => {
    expect(skillKeyFromName(name)).toBe(key);
  });
});

describe('skill list while NATIVE_DEVELOPMENT is on', () => {
  it('lists every built-in; the dev ones are opt-in, so off by default', async () => {
    const flagOn = await start(true);
    try {
      const res = await fetch(`http://127.0.0.1:${flagOn.port}${me()}`, {
        headers: { authorization: 'Bearer good-a' },
      });
      const skills = SkillList.parse(await res.json()).skills;
      expect(skills.map((s) => s.key)).toEqual([...BUILTIN_SKILL_KEYS]);
      expect(skills.map((s) => s.key)).toEqual(expect.arrayContaining([...ENGINEERING_SKILL_KEYS]));
      for (const skill of BUILTIN_SKILLS) {
        expect(skills.find((s) => s.key === skill.key)?.defaultEnabled, skill.key).toBe(
          !skill.optIn,
        );
      }
      const dev: readonly string[] = DEV_SKILL_KEYS;
      expect(skills.filter((s) => dev.includes(s.key))).toHaveLength(DEV_SKILL_KEYS.length);
    } finally {
      await flagOn.close();
    }
  });
});

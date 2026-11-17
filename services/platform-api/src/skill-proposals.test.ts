import { createHash } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ReviewSummary, SkillProposal, SkillProposalList } from '@magnet/api-contract';
import { SKILL_INSTRUCTIONS_MAX, builtinSkill } from '@magnet/api-contract/skills';
import type { Agents } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { admin } from './agent-create-harness.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const USER = ulid();
const OTHER = ulid();
const AGENT = ulid();
const TASK = ulid();
const NONE = { rows: [], rowCount: 0 };
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

interface Proposal {
  id: string;
  userId: string;
  agentId: string;
  taskId: string;
  key: string;
  kind: 'new' | 'update';
  name: string;
  description: string;
  instructions: string;
  baseHash: string | null;
  fromOutsideContent: boolean;
  status: string;
  createdAt: Date;
  decidedAt: Date | null;
}
interface SkillRow {
  userId: string;
  key: string;
  builtin: boolean;
  name: string;
  description: string;
  instructions: string;
  scope: string | null;
}
interface Version {
  userId: string;
  key: string;
  instructions: string;
  origin: string;
  proposalId: string | null;
}

/** In-memory runtime.skill_proposal, user_skills and skill_version of every user. */
const db = { proposals: [] as Proposal[], skills: [] as SkillRow[], versions: [] as Version[] };
/** Every SQL text the fake pool has been asked to run. */
const seenSql: string[] = [];
const rowsOf = <T>(rows: T[]) => Promise.resolve({ rows, rowCount: rows.length });
const done = (rowCount: number) => Promise.resolve({ rows: [], rowCount });

function proposalQuery(tenant: string, sql: string, p: unknown[]) {
  const mine = db.proposals.filter((r) => r.userId === tenant);
  if (sql.startsWith('UPDATE')) {
    const row = mine.find((r) => r.id === p[0] && r.status === 'pending');
    if (row === undefined) return rowsOf([]);
    Object.assign(row, { status: p[1], decidedAt: new Date() });
    return rowsOf([{ ...row }]);
  }
  if (sql.includes('count(*)')) {
    const n = mine.filter((r) => r.status === p[0]).length;
    return rowsOf([{ count: String(n) }]);
  }
  if (sql.includes('WHERE id = $1')) return rowsOf(mine.filter((r) => r.id === p[0]));
  const status = p[0] as string | null;
  return rowsOf(mine.filter((r) => status === null || r.status === status));
}

function skillQuery(sql: string, p: unknown[]) {
  const [userId, key] = p as string[];
  const mine = db.skills.filter((r) => r.userId === userId);
  const row = mine.find((r) => r.key === key);
  const texts = { name: p[2] as string, description: p[3] as string, instructions: p[4] as string };
  if (sql.startsWith('SELECT key')) {
    return rowsOf(mine.filter((r) => p[1] === null || r.scope === null || r.scope === p[1]));
  }
  if (sql.includes('count(*)')) return rowsOf([{ n: mine.filter((r) => !r.builtin).length }]);
  if (sql.startsWith('INSERT')) {
    const builtin = sql.includes('DO UPDATE');
    if (row !== undefined && !builtin) return done(0);
    if (row !== undefined) Object.assign(row, texts);
    else db.skills.push({ userId, key, builtin, ...texts, scope: (p[5] as string) ?? null });
    return done(1);
  }
  if (sql.includes('scope_agent_id = NULL')) {
    if (row !== undefined) row.scope = null;
    return done(row === undefined ? 0 : 1);
  }
  if (row === undefined || row.builtin) return done(0);
  Object.assign(row, texts);
  return done(1);
}

function versionQuery(tenant: string, p: unknown[]) {
  const [, key, , , instructions, origin, proposalId] = p as (string | null)[];
  const v = {
    userId: tenant,
    key: key ?? '',
    instructions: instructions ?? '',
    origin: origin ?? '',
  };
  db.versions.push({ ...v, proposalId: proposalId ?? null });
  return rowsOf([v]);
}

/** A pool whose clients act for the tenant their transaction set in `app.user_id`. */
function fakePool(): pg.Pool {
  const connect = () => {
    let tenant = '';
    const query = vi.fn((sql: string, p: unknown[] = []) => {
      seenSql.push(sql);
      if (sql.includes("set_config('app.user_id'")) tenant = p[0] as string;
      if (sql.includes('runtime.skill_proposal')) return proposalQuery(tenant, sql, p);
      if (sql.includes('runtime.skill_version')) return versionQuery(tenant, p);
      if (sql.includes('runtime.user_skills')) return skillQuery(sql, p);
      return Promise.resolve(NONE);
    });
    return Promise.resolve({ query, release: vi.fn() });
  };
  return { connect } as unknown as pg.Pool;
}

const getAgent = vi.fn((req: { agentId: string }) =>
  req.agentId === AGENT
    ? Promise.resolve({ name: 'Alice' })
    : Promise.reject(new ConnectError('x', Code.NotFound)),
);
const agents = { getAgent } as unknown as Client<typeof Agents>;
let server: HttpServer;
let base: string;
let clock = 0;

const call = (method: string, path: string, body?: unknown, who = 'a'): Promise<Response> =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer good-${who}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const accept = (id: string, edits?: object) =>
  call('POST', `/v1/me/skill-proposals/${id}/accept`, edits);
const reject = (id: string) => call('POST', `/v1/me/skill-proposals/${id}/reject`);
const list = async (query = '') =>
  SkillProposalList.parse(await (await call('GET', `/v1/me/skill-proposals${query}`)).json())
    .proposals;
const pendingCount = async () =>
  ReviewSummary.parse(await (await call('GET', '/v1/me/review/summary')).json()).pending_count;

/** Files a pending proposal of USER's agent, as the agent worker would. */
function file(over: Partial<Proposal> = {}): Proposal {
  const row: Proposal = {
    id: ulid(),
    userId: USER,
    agentId: AGENT,
    taskId: TASK,
    key: 'triage-inbox',
    kind: 'new',
    name: 'Triage inbox',
    description: 'Sort new mail.',
    instructions: 'Label each message.',
    baseHash: null,
    fromOutsideContent: false,
    status: 'pending',
    createdAt: new Date((clock += 1000)),
    decidedAt: null,
    ...over,
  };
  db.proposals.push(row);
  return row;
}
const custom = (key: string, instructions: string, scope: string | null = null) =>
  db.skills.push({
    userId: USER,
    key,
    builtin: false,
    name: key,
    description: 'd',
    instructions,
    scope,
  });
const skill = (key: string) => db.skills.find((r) => r.userId === USER && r.key === key);

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER, b: OTHER }, USER),
      agents,
      agentAdmin: admin,
      pool: fakePool(),
      webOrigin: 'https://app.example',
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  db.proposals = [];
  db.skills = [];
  db.versions = [];
  seenSql.length = 0;
});

describe('skill proposal review routes', () => {
  it('counts pending proposals in SQL for zero, one and several, as a number', async () => {
    expect(await pendingCount()).toBe(0);
    file();
    expect(await pendingCount()).toBe(1);
    file({ key: 'b' });
    file({ key: 'c', status: 'rejected' });
    file({ key: 'd', userId: OTHER });
    seenSql.length = 0;
    const body = (await (await call('GET', '/v1/me/review/summary')).json()) as ReviewSummary;
    expect(body).toEqual({ pending_count: 2 });
    expect(seenSql.some((s) => s.includes('count(*)'))).toBe(true);
    expect(seenSql.some((s) => s.includes('ORDER BY created_at'))).toBe(false);
  });

  it('lists pending proposals newest first, all with ?status=all, and gets one with its current text', async () => {
    custom('sort-mail', 'Old steps.');
    const older = file();
    const newer = file({ key: 'sort-mail', kind: 'update', baseHash: sha('Old steps.') });
    const decided = file({ key: 'other', status: 'rejected' });
    expect((await list()).map((p) => p.id)).toEqual([newer.id, older.id]);
    expect((await list('?status=all')).map((p) => p.id)).toEqual([decided.id, newer.id, older.id]);
    expect((await call('GET', '/v1/me/skill-proposals?status=bogus')).status).toBe(
      HTTP_BAD_REQUEST,
    );

    const one = SkillProposal.parse(
      await (await call('GET', `/v1/me/skill-proposals/${newer.id}`)).json(),
    );
    expect(one).toMatchObject({ agent_name: 'Alice', kind: 'update', status: 'pending' });
    expect(one.current).toEqual({
      name: 'sort-mail',
      description: 'd',
      instructions: 'Old steps.',
    });
    expect((await list())[1]?.current).toBeNull();
  });

  it('accepts a new skill scoped to the proposing agent, with an agent_proposal version', async () => {
    const p = file();
    const res = await accept(p.id);
    expect(res.status).toBe(HTTP_OK);
    expect(SkillProposal.parse(await res.json()).status).toBe('accepted');
    expect(skill('triage-inbox')).toMatchObject({ scope: AGENT, instructions: p.instructions });
    expect(db.versions).toEqual([
      expect.objectContaining({ key: 'triage-inbox', origin: 'agent_proposal', proposalId: p.id }),
    ]);
    expect(await pendingCount()).toBe(0);
  });

  it('accepts an update with the user edits, leaving its scope as it is', async () => {
    custom('sort-mail', 'Old steps.', AGENT);
    const p = file({ key: 'sort-mail', kind: 'update', baseHash: sha('Old steps.') });
    expect((await accept(p.id, { instructions: 'Edited steps.' })).status).toBe(HTTP_OK);
    expect(skill('sort-mail')).toMatchObject({ instructions: 'Edited steps.', scope: AGENT });
    expect(db.versions[0]).toMatchObject({ origin: 'agent_proposal', proposalId: p.id });
  });

  it('accepts an update of a built-in as an override of its default text', async () => {
    const def = builtinSkill('web-research');
    const p = file({ key: 'web-research', kind: 'update', baseHash: sha(def?.instructions ?? '') });
    expect((await accept(p.id)).status).toBe(HTTP_OK);
    expect(skill('web-research')).toMatchObject({ builtin: true, instructions: p.instructions });
  });

  it.each([
    ['base_changed', () => custom('sort-mail', 'Changed since.'), sha('Old steps.')],
    ['skill_gone', () => undefined, sha('Old steps.')],
  ])('answers 409 %s for an update whose base moved', async (code, setup, baseHash) => {
    setup();
    const p = file({ key: 'sort-mail', kind: 'update', baseHash });
    const res = await accept(p.id);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code });
    expect(db.versions).toEqual([]);
    expect(await pendingCount()).toBe(1);
  });

  it('answers 409 key_taken for a new skill whose key now exists', async () => {
    custom('triage-inbox', 'Mine.');
    const res = await accept(file().id);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'key_taken' });
    expect(skill('triage-inbox')?.instructions).toBe('Mine.');
  });

  it('answers 409 key_taken for a new skill whose key is reserved, writing nothing', async () => {
    const p = file({ key: 'dev-plan' });
    const res = await accept(p.id);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'key_taken' });
    expect(seenSql.some((s) => s.startsWith('INSERT'))).toBe(false);
    expect(db.skills).toEqual([]);
    expect(db.versions).toEqual([]);
    expect(await pendingCount()).toBe(1);
  });

  it('answers 409 already_decided to a second accept and to a reject after it', async () => {
    const p = file();
    expect((await accept(p.id)).status).toBe(HTTP_OK);
    const again = await accept(p.id);
    expect(again.status).toBe(HTTP_CONFLICT);
    expect(await again.json()).toMatchObject({ code: 'already_decided' });
    expect((await reject(p.id)).status).toBe(HTTP_CONFLICT);
    expect(db.versions).toHaveLength(1);
  });

  it('rejects a pending proposal, freeing its slot of the per-agent cap', async () => {
    const p = file();
    file({ key: 'b' });
    expect(await pendingCount()).toBe(2);
    const res = await reject(p.id);
    expect(res.status).toBe(HTTP_OK);
    expect(SkillProposal.parse(await res.json()).status).toBe('rejected');
    expect(await pendingCount()).toBe(1);
    expect(db.skills).toEqual([]);
  });

  it('widens a scoped skill to every agent; 404 for an unknown key', async () => {
    custom('sort-mail', 'Steps.', AGENT);
    expect((await call('POST', '/v1/me/skills/sort-mail/widen')).status).toBe(HTTP_NO_CONTENT);
    expect(skill('sort-mail')?.scope).toBeNull();
    expect((await call('POST', '/v1/me/skills/ghost/widen')).status).toBe(HTTP_NOT_FOUND);
  });

  it("answers 404 for another user's proposal and for a malformed id", async () => {
    const p = file({ userId: OTHER });
    expect((await call('GET', `/v1/me/skill-proposals/${p.id}`)).status).toBe(HTTP_NOT_FOUND);
    expect((await accept(p.id)).status).toBe(HTTP_NOT_FOUND);
    expect((await reject(p.id)).status).toBe(HTTP_NOT_FOUND);
    expect((await call('GET', '/v1/me/skill-proposals/nope')).status).toBe(HTTP_NOT_FOUND);
    expect(await list()).toEqual([]);
    expect(p.status).toBe('pending');
  });

  it('answers 400 for edited text over the cap, or an unknown field, and changes nothing', async () => {
    const p = file();
    const tooLong = { instructions: 'x'.repeat(SKILL_INSTRUCTIONS_MAX + 1) };
    expect((await accept(p.id, tooLong)).status).toBe(HTTP_BAD_REQUEST);
    expect((await accept(p.id, { key: 'other' })).status).toBe(HTTP_BAD_REQUEST);
    expect(db.skills).toEqual([]);
    expect(await pendingCount()).toBe(1);
  });
});

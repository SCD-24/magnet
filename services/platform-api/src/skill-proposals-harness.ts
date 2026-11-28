/**
 * The in-memory skill proposal store, the fake pool over it and the platform-api server the skill
 * proposal route tests share. One server per test file: {@link startSkillServer} in `beforeAll`,
 * {@link stopSkillServer} in `afterAll`, {@link resetStore} in `beforeEach`.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ReviewSummary, SkillProposalList } from '@magnet/api-contract';
import type { Agents } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { vi } from 'vitest';
import { admin } from './agent-create-harness.js';
import { createRoutes } from './routes.js';
import type { RoutesDeps } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

/** The signed-in user of token `good-a`. */
export const USER = ulid();
/** Another user, of token `good-b`. */
export const OTHER = ulid();
/** The one agent the fake registry knows (named Alice). */
export const AGENT = ulid();
const TASK = ulid();
const NONE = { rows: [], rowCount: 0 };

/** One stored proposal of the fake store. */
export interface Proposal {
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
export const db = {
  proposals: [] as Proposal[],
  skills: [] as SkillRow[],
  versions: [] as Version[],
};
/** Every SQL text the fake pool has been asked to run. */
export const seenSql: string[] = [];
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
    const excluded = p[1] as string[];
    const n = mine.filter((r) => r.status === p[0] && !excluded.includes(r.key)).length;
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
let deps: RoutesDeps;
let clock = 0;

/** Starts the file's server, with NATIVE_DEVELOPMENT off. */
export async function startSkillServer(): Promise<void> {
  deps = {
    verifier: stubVerifier,
    userDirectory: stubDirectory({ a: USER, b: OTHER }, USER),
    agents,
    agentAdmin: admin,
    pool: fakePool(),
    webOrigin: 'https://app.example',
  };
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes(deps),
  });
  base = `http://127.0.0.1:${server.port}`;
}

/** Closes the file's server. */
export const stopSkillServer = (): Promise<void> => server.close();

/** Sets NATIVE_DEVELOPMENT for the requests that follow. */
export function setNativeDevelopment(on: boolean): void {
  deps.nativeDevelopment = on;
}

/** Empties the store and the SQL log. */
export function resetStore(): void {
  db.proposals = [];
  db.skills = [];
  db.versions = [];
  seenSql.length = 0;
}

/** One request as user `who`; `body` is sent as JSON. */
export const call = (method: string, path: string, body?: unknown, who = 'a'): Promise<Response> =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer good-${who}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
/** Accepts a proposal, with optional edits. */
export const accept = (id: string, edits?: object): Promise<Response> =>
  call('POST', `/v1/me/skill-proposals/${id}/accept`, edits);
/** Rejects a proposal. */
export const reject = (id: string): Promise<Response> =>
  call('POST', `/v1/me/skill-proposals/${id}/reject`);
/** The listed proposals. */
export const list = async (query = '') =>
  SkillProposalList.parse(await (await call('GET', `/v1/me/skill-proposals${query}`)).json())
    .proposals;
/** The review badge's pending count. */
export const pendingCount = async (): Promise<number> =>
  ReviewSummary.parse(await (await call('GET', '/v1/me/review/summary')).json()).pending_count;

/** Files a pending proposal of USER's agent, as the agent worker would. */
export function file(over: Partial<Proposal> = {}): Proposal {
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
/** Stores a custom skill of USER. */
export const custom = (key: string, instructions: string, scope: string | null = null) =>
  db.skills.push({
    userId: USER,
    key,
    builtin: false,
    name: key,
    description: 'd',
    instructions,
    scope,
  });
/** The stored skill row of USER with this key. */
export const skill = (key: string) => db.skills.find((r) => r.userId === USER && r.key === key);

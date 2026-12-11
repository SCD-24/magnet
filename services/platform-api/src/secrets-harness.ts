import { randomUUID } from 'node:crypto';
import type { Client } from '@connectrpc/connect';
import type { UserSecretRow } from '@magnet/db';
import type { Agents, UserSecrets } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, vi } from 'vitest';
import type { Mock } from 'vitest';
import { createRoutes } from './routes.js';
import type { Verifier } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

export const HTTP_OK = 200;
export const HTTP_CREATED = 201;
export const HTTP_NO_CONTENT = 204;
export const HTTP_BAD_REQUEST = 400;
export const HTTP_FORBIDDEN = 403;
export const HTTP_NOT_FOUND = 404;
export const HTTP_CONFLICT = 409;
export const HTTP_BAD_GATEWAY = 502;
export const HTTP_UNAVAILABLE = 503;
export const PG_UNIQUE_VIOLATION = '23505';
export const USER = ulid();
export const OTHER = ulid();
/** Obviously fake; it must never show up in a response or a log line. */
export const FAKE_VALUE = 'fake-value-do-not-leak-7f3a9c';
export const CREATE = {
  name: 'github',
  host: 'api.github.com',
  scheme: 'bearer',
  value: FAKE_VALUE,
};
const NONE = { rows: [], rowCount: 0 };
export const ROUTE_OPEN = {
  ...{ prefixes: [], agents: [], unscopedDefault: false, respectExistingAuth: false },
  askEachTime: false,
};
export const ROUTE_GITHUB = { ...ROUTE_OPEN, handle: 'user.github' };
export const AGENT_A = ulid();
export const AGENT_B = ulid();

/** In-memory runtime.user_secret that rolls back to its state at BEGIN, as Postgres would. */
export interface FakeDb {
  rows: UserSecretRow[];
  /** What `computer.secrets_placement()` answers; none (no row) when unset. */
  placement?:
    | {
        shared_vm: string | null;
        root_now: boolean;
        root_before: boolean;
        isolated_agents: string[];
      }
    | undefined;
  /** When set, the next INSERT raises it, as the route-guard trigger would on a lost race. */
  raise?: Error | undefined;
}

export function row(userId: string, over: Partial<UserSecretRow>): UserSecretRow {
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
    path_prefixes: [],
    agent_ids: [],
    unscoped_default: false,
    respect_existing_auth: false,
    injections: [],
    ask_each_time: false,
    ...over,
  };
}

const answer = <T>(rows: T[]) => Promise.resolve({ rows, rowCount: rows.length });

/**
 * INSERT of a pending row: params are user, name, host, scheme, header, username, ... task,
 * prefixes, agents, unscoped default, respect existing auth, injections (JSON). Only the name is
 * unique here: route conflicts are the trigger's, which the routes also check themselves.
 */
function insertRow(db: FakeDb, p: unknown[]) {
  const [userId = '', name = '', host = '', scheme = '', header = null, username = null] =
    p as string[];
  const raised = db.raise;
  db.raise = undefined;
  const clash = db.rows.some((r) => r.user_id === userId && r.name === name);
  if (raised !== undefined) return Promise.reject(raised);
  if (clash)
    return Promise.reject(Object.assign(new Error('unique'), { code: PG_UNIQUE_VIOLATION }));
  const made = row(userId, {
    ...{ name, host, header, username },
    scheme: scheme as UserSecretRow['scheme'],
    task_id: (p[8] as string | null) ?? null,
    path_prefixes: p[9] as string[],
    agent_ids: p[10] as string[],
    unscoped_default: p[11] as boolean,
    respect_existing_auth: p[12] as boolean,
    injections: JSON.parse(p[13] as string) as UserSecretRow['injections'],
  });
  db.rows.push(made);
  return answer([made]);
}

/** UPDATE of a status: the SQL of each helper tells which transition it is. */
function updateRow(db: FakeDb, sql: string, p: unknown[]) {
  if (sql.startsWith('UPDATE runtime.user_secret SET updated_at')) return updateRouting(db, sql, p);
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

/** UPDATE of the routing columns of a live row: `column = $n` pairs name the params to set. */
function updateRouting(db: FakeDb, sql: string, p: unknown[]) {
  const mine = db.rows.find((r) => r.user_id === p[0] && r.id === p[1] && r.status !== 'revoked');
  if (mine === undefined) return answer([]);
  const raised = db.raise;
  db.raise = undefined;
  if (raised !== undefined) return Promise.reject(raised);
  for (const [, column, n] of sql.matchAll(/(\w+) = \$(\d+)/g)) {
    (mine as unknown as Record<string, unknown>)[column ?? ''] = p[Number(n) - 1];
  }
  return answer([mine]);
}

/** DELETE of a revoked row by id: the role's policy lets nothing else go. */
function deleteRow(db: FakeDb, p: string[]) {
  const gone = db.rows.filter((r) => r.id === p[0] && r.status === 'revoked');
  db.rows = db.rows.filter((r) => !gone.includes(r));
  return answer(gone.map((r) => ({ id: r.id })));
}

/** Last generation handed out per (user, host), as the runtime.user_secret_host_generation table. */
const generations = new Map<string, bigint>();

/** The per-host generation upsert: the larger of a clock and the last one plus one. */
function nextGeneration(p: unknown[]) {
  const key = `${String(p[0])}/${String(p[1])}`;
  const clock = BigInt(Date.now()) * 1000n;
  const last = generations.get(key);
  const next = last === undefined || clock > last ? clock : last + 1n;
  generations.set(key, next);
  return answer([{ generation: next.toString() }]);
}

/** A pool whose clients answer the user_secret SQL from `db`. */
export function fakePool(db: FakeDb): pg.Pool {
  const connect = () => {
    let snapshot: UserSecretRow[] = [];
    const query = vi.fn((sql: string, p: unknown[] = []) => {
      if (sql === 'BEGIN') snapshot = db.rows.map((r) => ({ ...r }));
      if (sql === 'ROLLBACK') db.rows = snapshot;
      if (sql.includes('computer.secrets_placement'))
        return answer(db.placement ? [db.placement] : []);
      if (sql.includes('runtime.user_secret_host_generation')) return nextGeneration(p);
      if (!sql.includes('runtime.user_secret')) return Promise.resolve(NONE);
      if (sql.startsWith('INSERT')) return insertRow(db, p);
      if (sql.startsWith('UPDATE')) return updateRow(db, sql, p);
      if (sql.startsWith('DELETE')) return deleteRow(db, p as string[]);
      const mine = db.rows.filter((r) => r.user_id === p[0]);
      if (sql.includes('id = $2')) return answer(mine.filter((r) => r.id === p[1]));
      if (sql.includes('host = $2')) {
        return answer(mine.filter((r) => r.host === p[1] && r.status !== 'revoked'));
      }
      return answer(mine);
    });
    return Promise.resolve({ query, release: vi.fn() });
  };
  return { connect } as unknown as pg.Pool;
}

export const db: FakeDb = { rows: [] };
/** The gateway request a stub receives; only `routes` is read by the tests. */
type GatewayRequest = { routes: unknown[] } & Record<string, unknown>;
type GatewayStub = Mock<(req: GatewayRequest, opts?: { timeoutMs?: number }) => Promise<unknown>>;
export const putSecret: GatewayStub = vi.fn();
export const deleteSecret: GatewayStub = vi.fn();
export const putHostRoutes: GatewayStub = vi.fn();
export const getPublicValues: Mock<(req: Record<string, unknown>) => Promise<unknown>> = vi.fn();
export const userSecrets = {
  ...{ putSecret, deleteSecret, putHostRoutes, getPublicValues },
} as unknown as Client<typeof UserSecrets>;
export const getAgent: Mock<(req: Record<string, unknown>) => Promise<unknown>> = vi.fn();
export const listAgents: Mock<(req: Record<string, unknown>) => Promise<unknown>> = vi.fn();
export const agents = { getAgent, listAgents } as unknown as Client<typeof Agents>;
export const logLines: string[] = [];
let server: HttpServer;
let base: string;

export function start(secrets: Client<typeof UserSecrets> | undefined): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'trace', { write: (line: string) => void logLines.push(line) }),
    handler: createRoutes({
      verifier,
      userDirectory: stubDirectory({ a: USER, b: OTHER }, USER),
      agents,
      pool: fakePool(db),
      userSecrets: secrets,
      webOrigin: 'https://app.example',
    }),
  });
}

/** `good-<name>` is a plain login; `good-<name>-stepup` carries a fresh step-up (acr, auth_time). */
const verifier: Verifier = {
  async verify(input) {
    const stepUp = (input ?? '').endsWith('-stepup');
    const id = await stubVerifier.verify((input ?? '').replace(/-stepup$/, ''));
    return stepUp ? { ...id, acr: 'stepup', authTime: Math.floor(Date.now() / 1000) } : id;
  },
};

export const call = (
  method: string,
  path: string,
  body?: unknown,
  token = 'good-a',
): Promise<Response> =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
export const seed = (userId: string, over: Partial<UserSecretRow> = {}): UserSecretRow => {
  const made = row(userId, over);
  db.rows.push(made);
  return made;
};

/** Register the server and per-test reset hooks of a secrets route suite. */
export function useSecretsHarness(): void {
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
    putHostRoutes.mockReset().mockResolvedValue({});
    getPublicValues.mockReset().mockResolvedValue({ values: [] });
    db.raise = undefined;
    db.placement = undefined;
    getAgent.mockReset().mockResolvedValue({});
    listAgents
      .mockReset()
      .mockResolvedValue({ agents: [{ id: AGENT_A }, { id: AGENT_B }], nextPageToken: '' });
  });
}

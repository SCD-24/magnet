/*
 * Harness of the group-rooms E2E (rooms.e2e.db.test.ts): the real platform-api `createRoutes`
 * (as a role inheriting platform_api_rooms + platform_api_reader), the real event-ingestion
 * `createMessagesHandler` (as event_ingestion_writer) and the real agent-runtime `createSubscriber`
 * (as runtime_service) over one real Postgres, with a fixture-only agent registry and a recording
 * `workflow.start`. Never imported by production code (excluded from the build).
 *
 * Fixtures are append-only with unique ULIDs; only the subscriber cursors a test created are
 * deleted. Every subscriber cursor is seeded just below the scope's first event (see
 * {@link cursorJustBelow}) so a drain never replays other tests' or other files' history.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Client } from '@connectrpc/connect';
import { CURSOR_LOOKBACK_MS, createPool, withUserContext } from '@magnet/db';
import type { Agents } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { BearerVerifier, HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { decodeTime, encodeTime, ulid } from 'ulid';
import { createMessagesHandler } from '../../../../services/event-ingestion/src/messages.js';
import { createRoutes } from '../../../../services/platform-api/src/routes.js';
import {
  stubAgents,
  stubDirectory,
  stubVerifier,
} from '../../../../services/platform-api/src/test-helpers.js';
import { createRegistryAgents } from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import { insertUser } from './agent-message-e2e-db-harness.js';
import type { AgentFixture, UserFixture } from './agent-message-e2e-db-harness.js';
import type { ChannelTaskInput } from '../../../../services/agent-runtime/src/delivery-types.js';
import type { WorkflowStarter } from '../../../../services/agent-runtime/src/routing.js';
import { createSubscriber } from '../../../../services/agent-runtime/src/subscriber.js';
import type { Subscriber } from '../../../../services/agent-runtime/src/subscriber.js';
import { scopePoolToTenants } from '../../../../services/agent-runtime/src/tenant-agents-harness.js';

export { insertUser };
export type { AgentFixture, UserFixture };

/** The platform-api test users: bearer `good-u` is U, `good-v` is V. */
export type RoomUser = 'u' | 'v';

/** The seeded tenants: U owns A..E and F; V owns W. */
export interface RoomFixtures {
  suffix: string;
  u: UserFixture<'a' | 'b' | 'c' | 'd' | 'e' | 'f'>;
  v: UserFixture<'w'>;
  userIds: [string, string];
}

/** Pools of the roles involved, all against the same DATABASE_URL. */
export interface RoomPools {
  /** Migrator/admin: seeding, cursor management, raw assertions. */
  admin: pg.Pool;
  /** `SET ROLE runtime_service`: subscriber and activities. */
  runtime: pg.Pool;
  /** `SET ROLE platform_api_rooms_test` (platform_api_rooms + platform_api_reader): the API. */
  api: pg.Pool;
  /** `SET ROLE event_ingestion_writer`: POST /v1/messages. */
  ingestion: pg.Pool;
}

/** Result of an API call. */
export interface ApiResult<T = Record<string, unknown>> {
  status: number;
  body: T;
}

/** Options of {@link RoomsE2e.createRoom}. */
export interface CreateRoomOptions {
  agents: AgentFixture[];
  lead?: AgentFixture;
  wake?: 'mention' | 'all';
  title?: string;
  /**
   * Leave the room without a lead, as rooms made before the lead rule were (a legacy fixture: the
   * API gives a 2+ agent room a lead, so the lead is cleared directly in the database).
   */
  legacy?: boolean;
}

/** A started room stack. */
export interface RoomsE2e {
  pools: RoomPools;
  fx: RoomFixtures;
  /** Call the platform-api as `user`. */
  api<T = Record<string, unknown>>(
    user: RoomUser,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<ApiResult<T>>;
  /** Create a room through POST /v1/rooms as U (`legacy`: then clear its lead). */
  createRoom(opts: CreateRoomOptions): Promise<string>;
  /** Insert one more active agent (with a handle) owned by U. */
  newUAgent(): Promise<AgentFixture>;
  /**
   * A fresh scope: its own first-event tracking, recorded workflow starts and cursors. With
   * `temporal`, each recorded start is also handed to it (a real workflow run).
   */
  scope(temporal?: WorkflowStarter): RoomScope;
  close(): Promise<void>;
}

/** What one test sends and drains. */
export interface RoomScope {
  /** Every `workflow.start` the scope's subscribers made, in order. */
  starts: ChannelTaskInput[];
  /** POST /v1/messages as `user`; the first accepted event fixes the cursor seed. */
  post(
    user: RoomUser,
    threadId: string,
    text: string,
    targetAgentId?: string,
  ): Promise<{ status: number; code?: string; eventId?: string }>;
  /** Fix the cursor seed on an event that was inserted without `post` (a raw event). */
  track(eventId: string): void;
  /** A new subscriber with its own freshly seeded cursor (call after the first `post`). */
  subscriber(): Promise<Subscriber>;
  /** Drain one fresh subscriber. */
  drain(): Promise<void>;
  /** Put every cursor of this scope back below the first event (redelivery). */
  rewind(): Promise<void>;
}

const TEST_ROLE = 'platform_api_rooms_test';
const DUPLICATE_OBJECT = '42710';
const UNIQUE_VIOLATION = '23505';
const ULID_RANDOM_LEN = 16;
const ULID_TIME_LEN = 10;
const AGENT_NAMES = ['a', 'b', 'c', 'd', 'e', 'f'];

/**
 * A cursor whose lookback floor is the start of the millisecond of `eventId`: a drain from it
 * reads that event and everything after, and nothing older.
 */
export function cursorJustBelow(eventId: string): string {
  const ms = decodeTime(eventId) + CURSOR_LOOKBACK_MS;
  return encodeTime(ms, ULID_TIME_LEN) + '0'.repeat(ULID_RANDOM_LEN);
}

async function ensureApiRole(admin: pg.Pool): Promise<void> {
  try {
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
        CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_rooms, platform_api_reader;
      END IF;
    END $$`);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== DUPLICATE_OBJECT && code !== UNIQUE_VIOLATION) throw err;
  }
}

function poolAs(url: string, role?: string): pg.Pool {
  const pool = createPool(url);
  pool.on('error', () => undefined);
  if (role !== undefined) pool.on('connect', (c) => void c.query(`SET ROLE ${role}`));
  return pool;
}

async function seed(admin: pg.Pool): Promise<RoomFixtures> {
  const suffix = ulid().toLowerCase().slice(-12);
  const [uId, vId] = [ulid(), ulid()];
  const u = await insertUser(admin, uId, 'u', suffix, AGENT_NAMES);
  const v = await insertUser(admin, vId, 'v', suffix, ['w']);
  return {
    suffix,
    userIds: [uId, vId],
    u: { id: uId, agents: u as RoomFixtures['u']['agents'] },
    v: { id: vId, agents: v as RoomFixtures['v']['agents'] },
  };
}

async function insertExtraAgent(admin: pg.Pool, fx: RoomFixtures): Promise<AgentFixture> {
  const agent: AgentFixture = {
    id: ulid(),
    handle: `x${ulid().toLowerCase().slice(-12)}`,
    ownerId: fx.u.id,
  };
  await withUserContext(admin, fx.u.id, async (c) => {
    const agentSql = `INSERT INTO registry.agent (id, owner_id, handle, status) VALUES ($1, $2, $3, 'active')`;
    await c.query(agentSql, [agent.id, fx.u.id, agent.handle]);
    await c.query(
      `INSERT INTO registry.handle (handle, agent_id, owner_id, state) VALUES ($1, $2, $3, 'active')`,
      [agent.handle, agent.id, fx.u.id],
    );
  });
  return agent;
}

/** Clear a room's lead directly, building a legacy (pre lead rule) leadless room. */
async function clearLead(admin: pg.Pool, userId: string, roomId: string): Promise<void> {
  await withUserContext(admin, userId, (c) =>
    c.query('UPDATE runtime.room SET lead_agent_id = NULL WHERE id = $1', [roomId]),
  );
}

function dispatch(
  messages: ReturnType<typeof createMessagesHandler>,
  routes: ReturnType<typeof createRoutes>,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const handler = (req.url ?? '').startsWith('/v1/messages') ? messages : routes;
    void handler(req, res);
  };
}

async function startServer(pools: RoomPools, fx: RoomFixtures): Promise<HttpServer> {
  const logger = createLogger('e2e', 'silent');
  const subjects = { u: fx.u.id, v: fx.v.id };
  const routes = createRoutes({
    verifier: stubVerifier,
    userDirectory: stubDirectory(subjects, fx.u.agents.a.id),
    agents: stubAgents(() => ({})) as Client<typeof Agents>,
    pool: pools.api,
    webOrigin: 'https://app.example',
  });
  const messages = createMessagesHandler({
    verifier: stubVerifier as unknown as BearerVerifier,
    users: {
      resolveUser: (req) =>
        Promise.resolve({ userId: subjects[req.subject as RoomUser], status: 'approved' }),
    },
    pool: pools.ingestion,
    webOrigin: 'https://app.example',
    logger,
  });
  return startHttpServer({
    ...{ service: 'rooms-e2e', port: 0, host: '127.0.0.1', logger },
    handler: dispatch(messages, routes),
  });
}

function makeScope(
  stack: Pick<RoomsE2e, 'pools' | 'fx'>,
  base: string,
  allCursors: string[],
  temporal?: WorkflowStarter,
): RoomScope {
  const { pools, fx } = stack;
  const starts: ChannelTaskInput[] = [];
  const cursors: string[] = [];
  let first: string | undefined;
  const start: WorkflowStarter['workflow']['start'] = (name, options) => {
    starts.push(options.args[0]);
    return temporal === undefined ? Promise.resolve({}) : temporal.workflow.start(name, options);
  };
  const seedCursor = async (name: string): Promise<void> => {
    if (first === undefined) throw new Error('post a message before creating a subscriber');
    await pools.admin.query(
      `INSERT INTO runtime.subscription_cursor (name, last_event_id, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (name) DO UPDATE SET last_event_id = EXCLUDED.last_event_id`,
      [name, cursorJustBelow(first)],
    );
  };
  const subscriber = async (): Promise<Subscriber> => {
    const cursorName = `e2e-rooms-${ulid()}`;
    cursors.push(cursorName);
    allCursors.push(cursorName);
    await seedCursor(cursorName);
    return createSubscriber({
      pool: scopePoolToTenants(pools.runtime, fx.userIds),
      listenClientFactory: () => Promise.reject(new Error('unused')),
      agents: createRegistryAgents(pools.admin, fx.userIds),
      temporal: { workflow: { start } },
      logger: createLogger('e2e', 'silent'),
      cursorName,
    });
  };
  return {
    starts,
    post: async (user, threadId, text, targetAgentId) => {
      const res = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
        body: JSON.stringify({ threadId, text, ...(targetAgentId ? { targetAgentId } : {}) }),
      });
      const body = (await res.json()) as { eventId?: string; code?: string };
      if (res.status === 202 && body.eventId !== undefined) first ??= body.eventId;
      return { status: res.status, ...body };
    },
    track: (eventId) => void (first ??= eventId),
    subscriber,
    drain: async () => (await subscriber()).drain(),
    rewind: async () => void (await Promise.all(cursors.map(seedCursor))),
  };
}

/**
 * Start the room stack against `url` (a migrated database).
 * @param url - DATABASE_URL.
 */
export async function startRoomsE2e(url: string): Promise<RoomsE2e> {
  const admin = poolAs(url);
  await ensureApiRole(admin);
  const pools: RoomPools = {
    admin,
    runtime: poolAs(url, 'runtime_service'),
    api: poolAs(url, TEST_ROLE),
    ingestion: poolAs(url, 'event_ingestion_writer'),
  };
  const fx = await seed(admin);
  const server = await startServer(pools, fx);
  const base = `http://127.0.0.1:${server.port}`;
  const api: RoomsE2e['api'] = async (user, method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: (text === '' ? {} : JSON.parse(text)) as never };
  };
  const stack = { pools, fx };
  const allCursors: string[] = [];
  return {
    ...stack,
    api,
    createRoom: async (opts) => {
      const res = await api<{ id: string }>('u', 'POST', '/v1/rooms', {
        title: opts.title ?? 'Team',
        agent_ids: opts.agents.map((a) => a.id),
        ...(opts.lead === undefined ? {} : { lead_agent_id: opts.lead.id }),
        ...(opts.wake === undefined ? {} : { wake: opts.wake }),
      });
      if (res.status !== 201) throw new Error(`create room failed: ${JSON.stringify(res)}`);
      if (opts.legacy === true) await clearLead(admin, fx.u.id, res.body.id);
      return res.body.id;
    },
    newUAgent: () => insertExtraAgent(admin, fx),
    scope: (temporal) => makeScope(stack, base, allCursors, temporal),
    close: async () => {
      await server.close();
      await admin.query('DELETE FROM runtime.subscription_cursor WHERE name = ANY($1)', [
        allCursors,
      ]);
      const { admin: a, runtime, api: rooms, ingestion } = pools;
      await Promise.all([a.end(), runtime.end(), rooms.end(), ingestion.end()]);
    },
  };
}

/**
 * Harness for the routines end-to-end suite: the real Platform API routines routes, its internal
 * routine-actions listener (mTLS, as agent-worker reaches it) and the real Task Scheduler (sync,
 * fire, cron and event loops) over ONE real Postgres. Only the Temporal client is a recording stub
 * and the scheduler clock is fake.
 *
 * Every service pool runs `SET ROLE <its service role>` so row-level security and grants apply
 * exactly as in production: the API as `platform_api_routines`, a read-only pool as
 * `platform_api_reader`, the scheduler as `scheduler_service`. Fixtures are seeded through the
 * service roles too (see routines-seed.ts); nothing touches a tenant table as the plain
 * `DATABASE_URL` login. Needs a migrated Postgres at `DATABASE_URL`.
 */
import { readFileSync } from 'node:fs';
import { saveCursor } from '@magnet/db';
import { createLogger, spiffeId, startHttpServer } from '@magnet/service-kit';
import type { HttpServer, Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { monotonicFactory } from 'ulid';
import { vi } from 'vitest';
import { createRoutinesClient } from '../../../../services/agent-worker/src/routines/client.js';
import type { RoutinesClient } from '../../../../services/agent-worker/src/routines/client.js';
import { createAgentRoutinesHandler } from '../../../../services/platform-api/src/agent-routines.js';
import { createRoutes } from '../../../../services/platform-api/src/routes.js';
import {
  insertAgentPair,
  stubAgents,
  stubDirectory,
  stubVerifier,
} from '../../../../services/platform-api/src/test-helpers.js';
import { cronTick, eventDrain } from '../../../../services/task-scheduler/src/loops.js';
import type { LoopDeps } from '../../../../services/task-scheduler/src/loops.js';
import {
  createSeed,
  eventIds,
  execAs,
  insertEvent,
  insertRoutine,
  insertRuns,
  purge,
} from '../../../../services/task-scheduler/src/routines-seed.js';
import type { Seed } from '../../../../services/task-scheduler/src/routines-seed.js';
import { syncTriggers } from '../../../../services/task-scheduler/src/sync.js';
import type {
  SyncResult,
  TriggerSourcesClient,
} from '../../../../services/task-scheduler/src/sync.js';

/** A seeded tenant: its user id and the bearer subject that authenticates as it. */
export interface Person {
  id: string;
  subject: string;
}

/** Two isolated tenants: U owns agents X and Y, V owns agent W. */
export interface Fixtures {
  u: Person & { x: string; y: string };
  v: Person & { w: string };
}

/** A `scheduling."trigger"` row as the scheduler stores it. */
export interface TriggerRecord {
  id: string;
  agent_id: string;
  kind: string;
  spec: unknown;
  goal: string;
  next_fire_at: Date | null;
  definition_version: number;
}

/** A `runtime.task` row. */
export interface TaskRecord {
  id: string;
  goal: string;
  routine_id: string | null;
  status: string;
  owner_agent_id: string;
}

/** An `event_log.event` row. */
export interface EventRecord {
  id: string;
  payload: Record<string, unknown>;
  trust: string;
  source: string;
}

/** The workflow input the scheduler passed to `workflow.start`. */
export interface StartedInput {
  taskId: string;
  userId: string;
  unattended?: boolean;
  userText: string;
}

/** A running Platform API and Task Scheduler over one database. */
export interface E2E {
  /** Service-role pools for fixtures, assertions and raw SQL (see routines-seed.ts). */
  seed: Seed;
  /** `platform_api_reader` pool (read-only). */
  reader: pg.Pool;
  /** `platform_api_routines` pool: the one the API serves from. */
  routines: pg.Pool;
  /** `scheduler_service` pool: the one the scheduler runs on. */
  scheduler: pg.Pool;
  logger: Logger;
  /** Recording `workflow.start` stub. */
  start: ReturnType<typeof vi.fn>;
  /** agent-worker's client of the internal routine-actions listener, over mTLS. */
  routinesClient: RoutinesClient;
  /** Seed a fresh U(X, Y) and V(W); removed by {@link E2E.cleanup}. */
  fixtures(): Promise<Fixtures>;
  /** Send a JSON request to the API as `who` (unauthenticated when null). */
  call(method: string, path: string, who: Person | null, body?: unknown): Promise<Response>;
  /** Set the scheduler's fake clock. */
  at(iso: string): void;
  /** Loop dependencies on the fake clock; `over` adds e.g. run-cap overrides or a cursor. */
  deps(over?: Partial<LoopDeps>): LoopDeps;
  /** One routine + trigger sync pass at the fake clock (no definition triggers). */
  sync(): Promise<SyncResult>;
  /** One cron tick at the fake clock. */
  tick(over?: Partial<LoopDeps>): Promise<number>;
  /** A fresh event cursor positioned at "now"; drain with it so only new events are seen. */
  cursor(): Promise<string>;
  /** One event drain on `cursorName`. */
  drain(cursorName: string, over?: Partial<LoopDeps>): Promise<number>;
  /** Insert an external event (as the event-ingestion path would). */
  event(userId: string, type: string, payload: unknown, source?: string): Promise<string>;
  /** Workflow starts whose input belongs to `userId`. */
  startsOf(userId: string): StartedInput[];
  triggers(routineId: string): Promise<TriggerRecord[]>;
  tasks(userId: string): Promise<TaskRecord[]>;
  events(userId: string, type: string): Promise<EventRecord[]>;
  /** Insert finished routine tasks whose ULID time is each age (ms) before `at`. */
  seedRuns(userId: string, routineId: string, at: Date, ages: number[]): Promise<void>;
  /** Insert a routine directly as `platform_api_routines` (bypassing the API's validation). */
  seedRoutine(userId: string, agentId: string, over?: Record<string, unknown>): Promise<string>;
  /** Remove everything the test's fixtures created (events are append-only and stay). */
  cleanup(): Promise<void>;
  /** Stop the server and close the pools. */
  close(): Promise<void>;
}

const START_CLOCK = '2026-01-01T00:00:00Z';
/** service-kit's test PKI: a localhost/127.0.0.1 server cert and a client cert (SPIFFE `allowed`). */
const FIXTURES = '../../../service-kit/src/__fixtures__/';
const fx = (name: string): Buffer => readFileSync(new URL(FIXTURES + name, import.meta.url));

const none: TriggerSourcesClient = {
  listTriggerSources: () => Promise.resolve({ sources: [], nextPageToken: '' }),
};

/** A valid schedule-routine create body (the agent comes from the path). */
export const scheduleBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'Morning digest',
  kind: 'schedule',
  cron: '0 9 * * *',
  timezone: 'UTC',
  prompt: 'Summarise my inbox',
  ...over,
});

/** A valid event-routine create body. */
export const eventBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'Inbox triage',
  kind: 'event',
  event_filter: { type: 'ext.ping' },
  prompt: 'triage it',
  ...over,
});

/**
 * Start the Platform API and wire the scheduler against `url`.
 * @param url - a migrated Postgres connection string.
 */
export async function startE2E(url: string): Promise<E2E> {
  const seed = createSeed(url);
  const { routines, reader, scheduler } = seed;
  const logger = createLogger('test', 'silent');
  const subjects: Record<string, string> = {};
  const created: string[] = [];
  const clock = { now: new Date(START_CLOCK) };
  // One strictly increasing id source for everything this harness writes (events, cursors and
  // the scheduler's own rows), so ids made in the same millisecond still sort in creation order.
  const newId = monotonicFactory();
  // Events and cursors written by the tests sort after any event another suite left stamped in the
  // future; the scheduler's own rows keep real-time ids so the rolling 24h windows read them right.
  const eventId = await eventIds(scheduler);
  const start = vi.fn().mockResolvedValue({});
  const server: HttpServer = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger,
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory(subjects),
      agents: stubAgents(() => ({})),
      pool: routines,
      webOrigin: 'https://app.example',
    }),
  });
  const base = `http://127.0.0.1:${String(server.port)}`;
  // The internal listener runs its own SET LOCAL ROLE platform_api_routines, as in production.
  const internal: HttpServer = await startHttpServer({
    ...{ service: 'platform-api-internal', port: 0, host: '127.0.0.1', logger },
    tls: { cert: fx('test-server.crt'), key: fx('test-server.key'), ca: fx('test-ca.crt') },
    handler: createAgentRoutinesHandler({
      ...{ pool: routines, logger, allowedCallers: [spiffeId('allowed')] },
    }),
  });
  const routinesClient = createRoutinesClient({
    url: `https://127.0.0.1:${String(internal.port)}`,
    tls: { cert: fx('test-allowed.crt'), key: fx('test-allowed.key'), ca: fx('test-ca.crt') },
  });
  const now = (): Date => clock.now;
  const deps = (over: Partial<LoopDeps> = {}): LoopDeps => ({
    ...{ pool: scheduler, logger, now, newId, temporal: { workflow: { start } } },
    ...over,
  });
  const person = (id: string): Person => {
    const subject = `s-${id}`;
    subjects[subject] = id;
    created.push(id);
    return { id, subject };
  };
  const asReader = async <T>(userId: string, sql: string, params: unknown[]): Promise<T[]> =>
    (await execAs(reader, userId, sql, params)).rows as T[];
  // The loops scan every tenant, so their own return value would count rows other tests left
  // behind. Count only the fires of this test's tenants instead.
  const firedCount = async (): Promise<number> => {
    let n = 0;
    for (const userId of created) {
      const [row] = await asReader<{ n: number }>(
        userId,
        "SELECT count(*)::int AS n FROM event_log.event WHERE type = 'trigger.fired' AND user_id = $1",
        [userId],
      );
      n += row?.n ?? 0;
    }
    return n;
  };
  const counted = async (run: () => Promise<unknown>): Promise<number> => {
    const before = await firedCount();
    await run();
    return (await firedCount()) - before;
  };
  return {
    ...{ seed, reader, routines, scheduler, logger, start, deps, routinesClient },
    async fixtures() {
      const [uId, vId] = [newId(), newId()];
      const u = await insertAgentPair(seed.registry, uId);
      const v = await insertAgentPair(seed.registry, vId);
      return {
        u: { ...person(uId), x: u.senderAgentId, y: u.recipientAgentId },
        v: { ...person(vId), w: v.senderAgentId },
      };
    },
    call: (method, path, who, body) =>
      fetch(`${base}${path}`, {
        method,
        headers: {
          ...(who === null ? {} : { authorization: `Bearer good-${who.subject}` }),
          'content-type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    at: (iso) => void (clock.now = new Date(iso)),
    sync: () => syncTriggers({ pool: scheduler, logger, registry: none, now }),
    tick: (over) => counted(() => cronTick(deps(over))),
    async cursor() {
      const name = `e2e-${newId()}`;
      await saveCursor(scheduler, name, eventId());
      return name;
    },
    drain: (cursorName, over) => counted(() => eventDrain(deps({ cursorName, ...over }))),
    event: (userId, type, payload, source = 'web') =>
      insertEvent(seed, userId, type, payload, source, eventId()),
    startsOf: (userId) =>
      start.mock.calls
        .map((call) => (call[1] as { args: [StartedInput] }).args[0])
        .filter((input) => input.userId === userId),
    triggers: async (routineId) =>
      (
        await scheduler.query<TriggerRecord>(
          `SELECT id, agent_id, kind, spec, goal, next_fire_at, definition_version
           FROM scheduling."trigger" WHERE routine_id = $1`,
          [routineId],
        )
      ).rows,
    tasks: (userId) =>
      asReader<TaskRecord>(
        userId,
        'SELECT id, goal, routine_id, status, owner_agent_id FROM runtime.task WHERE user_id = $1 ORDER BY id',
        [userId],
      ),
    events: (userId, type) =>
      asReader<EventRecord>(
        userId,
        'SELECT id, payload, trust, source FROM event_log.event WHERE user_id = $1 AND type = $2 ORDER BY id',
        [userId, type],
      ),
    seedRuns: (userId, routineId, at, ages) => insertRuns(seed, userId, routineId, at, ages),
    async seedRoutine(userId, agentId, over = {}) {
      const kind = over['kind'] === 'event' ? 'event' : 'schedule';
      return insertRoutine(seed, {
        userId,
        agentId,
        kind,
        name: 'seeded',
        prompt: 'seeded prompt',
        cron: typeof over['cron'] === 'string' ? over['cron'] : '0 * * * *',
        timezone: typeof over['timezone'] === 'string' ? over['timezone'] : 'UTC',
        eventFilter: over['event_filter'],
      });
    },
    async cleanup() {
      // Routines and triggers are the rows the services may delete; tasks, agents, users and
      // events are append-only for every service role and stay (each test uses fresh ULID tenants).
      await purge(seed, created.splice(0));
      start.mockClear();
      clock.now = new Date(START_CLOCK);
    },
    async close() {
      await Promise.all([server.close(), internal.close()]);
      await seed.close();
    },
  };
}

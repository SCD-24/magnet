/**
 * Harness for the routines end-to-end suite: the real Platform API routines routes and the real
 * Task Scheduler (sync, fire, cron and event loops) over ONE real Postgres. Only the Temporal
 * client is a recording stub and the scheduler clock is fake.
 *
 * Every service pool runs `SET ROLE <its service role>` so row-level security and grants apply
 * exactly as in production: the API as `platform_api_routines`, a read-only pool as
 * `platform_api_reader`, the scheduler as `scheduler_service`. Only the seeding pool (`admin`)
 * stays the migrator. Needs a migrated Postgres at `DATABASE_URL`.
 */
import { createPool, saveCursor, withUserContext } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer, Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { monotonicFactory, ulid } from 'ulid';
import { vi } from 'vitest';
import { createRoutes } from '../../platform-api/src/routes.js';
import {
  insertAgentPair,
  stubAgents,
  stubDirectory,
  stubVerifier,
} from '../../platform-api/src/test-helpers.js';
import { cronTick, eventDrain } from './loops.js';
import type { LoopDeps } from './loops.js';
import { syncTriggers } from './sync.js';
import type { SyncResult, TriggerSourcesClient } from './sync.js';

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
  admin: pg.Pool;
  /** `platform_api_reader` pool (read-only). */
  reader: pg.Pool;
  /** `platform_api_routines` pool: the one the API serves from. */
  routines: pg.Pool;
  /** `scheduler_service` pool: the one the scheduler runs on. */
  scheduler: pg.Pool;
  logger: Logger;
  /** Recording `workflow.start` stub. */
  start: ReturnType<typeof vi.fn>;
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
  /** Insert a routine directly as the owner (bypassing the API's validation). */
  seedRoutine(userId: string, agentId: string, over?: Record<string, unknown>): Promise<string>;
  /** Remove everything the test's fixtures created (events are append-only and stay). */
  cleanup(): Promise<void>;
  /** Stop the server and close the pools. */
  close(): Promise<void>;
}

const START_CLOCK = '2026-01-01T00:00:00Z';

const none: TriggerSourcesClient = {
  listTriggerSources: () => Promise.resolve({ sources: [], nextPageToken: '' }),
};

function serviceRolePool(url: string, role: string): pg.Pool {
  const pool = createPool(url);
  pool.on('connect', (c) => void c.query(`SET ROLE ${role}`));
  return pool;
}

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

const CLEANUP_STEPS = [
  'DELETE FROM scheduling."trigger" WHERE user_id = ANY($1::text[])',
  'DELETE FROM scheduling.routine WHERE user_id = ANY($1::text[])',
  'DELETE FROM runtime.task WHERE user_id = ANY($1::text[])',
  'DELETE FROM registry.agent WHERE owner_id = ANY($1::text[])',
  'DELETE FROM registry."user" WHERE id = ANY($1::text[])',
];

/**
 * Start the Platform API and wire the scheduler against `url`.
 * @param url - a migrated Postgres connection string.
 */
export async function startE2E(url: string): Promise<E2E> {
  const admin = createPool(url);
  const routines = serviceRolePool(url, 'platform_api_routines');
  const reader = serviceRolePool(url, 'platform_api_reader');
  const scheduler = serviceRolePool(url, 'scheduler_service');
  const logger = createLogger('test', 'silent');
  const subjects: Record<string, string> = {};
  const created: string[] = [];
  const clock = { now: new Date(START_CLOCK) };
  // One strictly increasing id source for everything this harness writes (events, cursors and
  // the scheduler's own rows), so ids made in the same millisecond still sort in creation order.
  const newId = monotonicFactory();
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
  const rows = async <T>(sql: string, params: unknown[]): Promise<T[]> =>
    (await admin.query(sql, params)).rows as T[];
  // The loops scan every tenant, so their own return value would count rows other tests left
  // behind. Count only the fires of this test's tenants instead.
  const firedCount = async (): Promise<number> =>
    (
      await admin.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM event_log.event WHERE type = 'trigger.fired' AND user_id = ANY($1::text[])",
        [created],
      )
    ).rows[0]?.n ?? 0;
  const counted = async (run: () => Promise<unknown>): Promise<number> => {
    const before = await firedCount();
    await run();
    return (await firedCount()) - before;
  };
  return {
    ...{ admin, reader, routines, scheduler, logger, start, deps },
    async fixtures() {
      const [uId, vId] = [newId(), newId()];
      const u = await insertAgentPair(admin, uId);
      const v = await insertAgentPair(admin, vId);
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
      await saveCursor(scheduler, name, newId());
      return name;
    },
    drain: (cursorName, over) => counted(() => eventDrain(deps({ cursorName, ...over }))),
    async event(userId, type, payload, source = 'web') {
      const id = newId();
      await admin.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, $2, $3, now(), $4, $5, 'untrusted')`,
        [id, type, JSON.stringify(payload), userId, source],
      );
      return id;
    },
    startsOf: (userId) =>
      start.mock.calls
        .map((call) => (call[1] as { args: [StartedInput] }).args[0])
        .filter((input) => input.userId === userId),
    triggers: (routineId) =>
      rows<TriggerRecord>(
        `SELECT id, agent_id, kind, spec, goal, next_fire_at, definition_version
         FROM scheduling."trigger" WHERE routine_id = $1`,
        [routineId],
      ),
    tasks: (userId) =>
      rows<TaskRecord>(
        'SELECT id, goal, routine_id, status, owner_agent_id FROM runtime.task WHERE user_id = $1 ORDER BY id',
        [userId],
      ),
    events: (userId, type) =>
      rows<EventRecord>(
        'SELECT id, payload, trust, source FROM event_log.event WHERE user_id = $1 AND type = $2 ORDER BY id',
        [userId, type],
      ),
    async seedRuns(userId, routineId, at, ages) {
      for (const age of ages) {
        await admin.query(
          `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, status, routine_id)
           VALUES ($1, $2, $3, 'normal', 0, 'done', $4)`,
          [ulid(at.getTime() - age), ulid(), userId, routineId],
        );
      }
    },
    async seedRoutine(userId, agentId, over = {}) {
      const id = ulid();
      const r: Record<string, unknown> = {
        ...{ kind: 'schedule', cron: '0 * * * *', timezone: 'UTC' },
        ...over,
      };
      await withUserContext(admin, userId, (c) =>
        c.query(
          `INSERT INTO scheduling.routine (id, user_id, agent_id, name, kind, cron, timezone, event_filter, prompt, enabled)
           VALUES ($1, $2, $3, 'seeded', $4, $5, $6, $7, 'seeded prompt', true)`,
          [
            id,
            userId,
            agentId,
            r.kind,
            r.kind === 'schedule' ? r.cron : null,
            r.timezone,
            r.kind === 'event' ? JSON.stringify(r['event_filter'] ?? { type: 'ext.ping' }) : null,
          ],
        ),
      );
      return id;
    },
    async cleanup() {
      const ids = created.splice(0);
      for (const sql of CLEANUP_STEPS) await admin.query(sql, [ids]);
      start.mockClear();
      clock.now = new Date(START_CLOCK);
    },
    async close() {
      await server.close();
      await Promise.all([admin.end(), routines.end(), reader.end(), scheduler.end()]);
    },
  };
}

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

export interface Person {
  id: string;
  subject: string;
}

export interface Fixtures {
  u: Person & { x: string; y: string };
  v: Person & { w: string };
}

export interface TriggerRecord {
  id: string;
  agent_id: string;
  kind: string;
  spec: unknown;
  goal: string;
  next_fire_at: Date | null;
  definition_version: number;
}

export interface TaskRecord {
  id: string;
  goal: string;
  routine_id: string | null;
  status: string;
  owner_agent_id: string;
}

export interface EventRecord {
  id: string;
  payload: Record<string, unknown>;
  trust: string;
  source: string;
}

export interface StartedInput {
  taskId: string;
  userId: string;
  unattended?: boolean;
  userText: string;
}

export interface E2E {
  seed: Seed;
  reader: pg.Pool;
  routines: pg.Pool;
  scheduler: pg.Pool;
  logger: Logger;
  start: ReturnType<typeof vi.fn>;
  routinesClient: RoutinesClient;
  fixtures(): Promise<Fixtures>;
  call(method: string, path: string, who: Person | null, body?: unknown): Promise<Response>;
  at(iso: string): void;
  deps(over?: Partial<LoopDeps>): LoopDeps;
  sync(): Promise<SyncResult>;
  tick(over?: Partial<LoopDeps>): Promise<number>;
  cursor(): Promise<string>;
  drain(cursorName: string, over?: Partial<LoopDeps>): Promise<number>;
  event(userId: string, type: string, payload: unknown, source?: string): Promise<string>;
  startsOf(userId: string): StartedInput[];
  triggers(routineId: string): Promise<TriggerRecord[]>;
  tasks(userId: string): Promise<TaskRecord[]>;
  events(userId: string, type: string): Promise<EventRecord[]>;
  seedRuns(userId: string, routineId: string, at: Date, ages: number[]): Promise<void>;
  seedRoutine(userId: string, agentId: string, over?: Record<string, unknown>): Promise<string>;
  cleanup(): Promise<void>;
  close(): Promise<void>;
}

const START_CLOCK = '2026-01-01T00:00:00Z';
const FIXTURES = '../../../service-kit/src/__fixtures__/';
const fx = (name: string): Buffer => readFileSync(new URL(FIXTURES + name, import.meta.url));

const none: TriggerSourcesClient = {
  listTriggerSources: () => Promise.resolve({ sources: [], nextPageToken: '' }),
};

export const scheduleBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'Morning digest',
  kind: 'schedule',
  cron: '0 9 * * *',
  timezone: 'UTC',
  prompt: 'Summarise my inbox',
  ...over,
});

export const eventBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'Inbox triage',
  kind: 'event',
  event_filter: { type: 'ext.ping' },
  prompt: 'triage it',
  ...over,
});

export async function startE2E(url: string): Promise<E2E> {
  const seed = createSeed(url);
  const { routines, reader, scheduler } = seed;
  const logger = createLogger('test', 'silent');
  const subjects: Record<string, string> = {};
  const created: string[] = [];
  const clock = { now: new Date(START_CLOCK) };
  const newId = monotonicFactory();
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

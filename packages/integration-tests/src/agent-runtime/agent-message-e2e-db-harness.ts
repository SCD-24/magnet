/*
 * Database-facing half of the agent-to-agent messaging E2E harness: pools per role, fixture
 * seeding (user U with agents X/Y/Z, user V with agent W), event/task seeding, query helpers,
 * `sendAs`, and the platform-api (routes + stream) wiring. Non-DB blocks live in
 * agent-message-e2e-harness.ts. Never imported by production code (excluded from the build).
 *
 * Fixtures are append-only and use fresh ULIDs per run, so nothing is cleaned up except the
 * subscriber cursors the test itself created (`deleteCursors`).
 */
import { withUserContext } from '@magnet/db';
import type { SendAgentMessageInput, SendAgentMessageResult } from '@magnet/runtime-contracts';
import pg from 'pg';
import { monotonicFactory, ulid } from 'ulid';

/* ------------------------------------------------------------------ pools */

/** Pools of the three roles the E2E uses, all against the same `DATABASE_URL`. */
export interface E2ePools {
  /** Connection as the migrator/admin role: seeding, cursor resets, assertions on raw rows. */
  admin: pg.Pool;
  /** `SET ROLE runtime_service`: what the runtime activities and subscribers run as. */
  runtime: pg.Pool;
  /** `SET ROLE platform_api_reader`: what platform-api routes and the stream read as. */
  reader: pg.Pool;
  /** End all pools. */
  close(): Promise<void>;
}

/** The DATABASE_URL, or undefined when DB tests must be skipped (`describe.skipIf(!dbUrl)`). */
export const e2eDatabaseUrl = (): string | undefined => process.env['DATABASE_URL'] || undefined;

const poolAs = (url: string, role?: string): pg.Pool => {
  const pool = new pg.Pool({ connectionString: url });
  pool.on('error', () => undefined);
  if (role !== undefined) pool.on('connect', (c) => void c.query(`SET ROLE ${role}`));
  return pool;
};

/** Create the admin / runtime_service / platform_api_reader pools. */
export function createE2ePools(url: string): E2ePools {
  const admin = poolAs(url);
  const runtime = poolAs(url, 'runtime_service');
  const reader = poolAs(url, 'platform_api_reader');
  return {
    admin,
    runtime,
    reader,
    close: async () => void (await Promise.all([admin.end(), runtime.end(), reader.end()])),
  };
}

/* ------------------------------------------------------------------ fixtures */

/** One seeded agent. */
export interface AgentFixture {
  id: string;
  /** Registered handle without `@`, lower-case, unique per run (use as `recipient`). */
  handle: string;
  ownerId: string;
}

/** One seeded user and its agents. */
export interface UserFixture<A extends string> {
  id: string;
  agents: Record<A, AgentFixture>;
}

/** The seeded tenants: U owns X, Y, Z (X is U's default agent); V owns W. */
export interface E2eFixtures {
  u: UserFixture<'x' | 'y' | 'z'>;
  v: UserFixture<'w'>;
  /** Unique suffix of this run (used in usernames, handles, cursor names). */
  suffix: string;
  /** Ids of both users: pass as the scope of `createRegistryAgents` / `allowedUserIds`. */
  userIds: [string, string];
}

/** Insert a user with one active agent (and handle) per name; the first is the default agent. */
export async function insertUser(
  admin: pg.Pool,
  id: string,
  name: string,
  suffix: string,
  agentNames: string[],
): Promise<Record<string, AgentFixture>> {
  const agents: Record<string, AgentFixture> = {};
  const newAgentId = monotonicFactory();
  for (const n of agentNames) {
    agents[n] = { id: newAgentId(), handle: `${n}${suffix}`, ownerId: id };
  }
  await withUserContext(admin, id, async (c) => {
    await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
      id,
      `e2e-${name}-${suffix}`,
    ]);
    for (const a of Object.values(agents)) {
      await c.query(
        `INSERT INTO registry.agent (id, owner_id, handle, status) VALUES ($1, $2, $3, 'active')`,
        [a.id, id, a.handle],
      );
      await c.query(
        `INSERT INTO registry.handle (handle, agent_id, owner_id, state)
         VALUES ($1, $2, $3, 'active')`,
        [a.handle, a.id, id],
      );
    }
    const first = Object.values(agents)[0];
    await c.query('UPDATE registry."user" SET default_agent_id = $1 WHERE id = $2', [
      first?.id,
      id,
    ]);
  });
  return agents;
}

/** Insert users U (agents X, Y, Z) and V (agent W) with unique ids and handles. */
export async function seedFixtures(admin: pg.Pool): Promise<E2eFixtures> {
  const suffix = ulid().toLowerCase().slice(-12);
  const [uId, vId] = [ulid(), ulid()];
  const u = await insertUser(admin, uId, 'u', suffix, ['x', 'y', 'z']);
  const v = await insertUser(admin, vId, 'v', suffix, ['w']);
  return {
    suffix,
    userIds: [uId, vId],
    u: { id: uId, agents: u as UserFixture<'x' | 'y' | 'z'>['agents'] },
    v: { id: vId, agents: v as UserFixture<'w'>['agents'] },
  };
}

/* ------------------------------------------------------------------ seeding rows */

/** Options of {@link seedUserMessage}. */
export interface UserMessageSeed {
  userId: string;
  /** Thread the message belongs to; a fresh ULID when omitted. */
  threadId?: string;
  text?: string;
  /** Address one agent by id (`targetAgentId`). */
  targetAgentId?: string;
  /** Address agents by handle (`mentions`, without `@`). */
  mentions?: string[];
}

/**
 * Insert a user `message.received` event (as the web-app would) for the router to pick up.
 * @returns the event id and the thread id.
 */
export async function seedUserMessage(
  admin: pg.Pool,
  seed: UserMessageSeed,
): Promise<{ eventId: string; threadId: string }> {
  const eventId = ulid();
  const threadId = seed.threadId ?? ulid();
  const payload = JSON.stringify({
    threadId,
    text: seed.text ?? 'hello',
    mentions: seed.mentions ?? [],
    ...(seed.targetAgentId === undefined ? {} : { targetAgentId: seed.targetAgentId }),
  });
  await withUserContext(admin, seed.userId, (c) =>
    c.query(
      `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
       VALUES ($1, NULL, NULL, 'message.received', $2, now(), $3, 'web-app', 'user')`,
      [eventId, payload, seed.userId],
    ),
  );
  return { eventId, threadId };
}

/** Options of {@link seedTask}. */
export interface TaskSeed {
  userId: string;
  ownerAgentId: string;
  /** Conversation lineage; defaults to a root task (hop 0, no correlation). */
  hop?: number;
  correlationId?: string | null;
  taskId?: string;
}

/**
 * Insert a runtime.task row (as runtime_service) so `sendAgentMessage` finds its sender task.
 * @returns the task id.
 */
export async function seedTask(runtime: pg.Pool, seed: TaskSeed): Promise<string> {
  const id = seed.taskId ?? ulid();
  await withUserContext(runtime, seed.userId, (c) =>
    c.query(
      `INSERT INTO runtime.task
         (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
          source_event_id, requested_by, hop, correlation_id)
       VALUES ($1, $2, $8, 'running', $3, $4, 'normal', 0, $5, 'user', $6, $7)`,
      [
        ...[id, seed.ownerAgentId, `wf-${id}`, seed.userId, ulid()],
        ...[seed.hop ?? 0, seed.correlationId ?? null, SENDER_TASK_GOAL],
      ],
    ),
  );
  return id;
}

/** Goal of the sender tasks {@link seedTask} seeds; no code under test creates them. */
export const SENDER_TASK_GOAL = 'e2e sender task';

/** A callable `sendAgentMessage` activity (the real one from `createSendAgentMessage`). */
export type SendActivity = (input: SendAgentMessageInput) => Promise<SendAgentMessageResult>;

/** Options of {@link sendAs}. */
export interface SendAsOptions {
  /** Idempotency key / Guard request id; fresh ULID by default. */
  requestId?: string;
  /** Use an existing sender task (e.g. a descendant task with hop > 0) instead of a new root one. */
  taskId?: string;
  /** Extra tool input (`priority`, `in_reply_to`). */
  extra?: Record<string, string>;
  /** `definitionVersion` of the proposal. Default '1'. */
  definitionVersion?: string;
}

/**
 * Invoke the real send activity as `sender`: creates a sender task row (unless `taskId` is
 * given) and sends `text` to `recipient` (a handle, with or without `@`, or anything the
 * activity should reject).
 * @returns the activity result plus the task and request ids used.
 */
export async function sendAs(
  ctx: { send: SendActivity; runtime: pg.Pool },
  sender: AgentFixture,
  recipient: string,
  text: string,
  opts: SendAsOptions = {},
): Promise<{ result: SendAgentMessageResult; taskId: string; requestId: string }> {
  const root = { userId: sender.ownerId, ownerAgentId: sender.id };
  const taskId = opts.taskId ?? (await seedTask(ctx.runtime, root));
  const requestId = opts.requestId ?? ulid();
  const result = await ctx.send({
    userId: sender.ownerId,
    taskId,
    senderAgentId: sender.id,
    definitionVersion: opts.definitionVersion ?? '1',
    requestId,
    input: { recipient, text, ...opts.extra },
  });
  return { result, taskId, requestId };
}

/* ------------------------------------------------------------------ queries (all RLS-scoped) */

/** A runtime.agent_message row (all columns, read as runtime_service). */
export interface AgentMessageRow {
  id: string;
  user_id: string;
  sender_agent_id: string;
  recipient_agent_id: string;
  thread_id: string;
  correlation_id: string;
  in_reply_to: string | null;
  idempotency_key: string;
  hop: number;
  sender_task_id: string;
  text: string;
  priority: string;
  event_id: string;
  /** Set for a room message (equals thread_id); null for a direct message. */
  room_id: string | null;
}

/** An event_log.event row. */
export interface EventLogRow {
  id: string;
  agent_id: string | null;
  task_id: string | null;
  type: string;
  payload: Record<string, unknown>;
  source: string;
  trust: string;
}

/** A runtime.task row. */
export interface TaskRow {
  id: string;
  owner_agent_id: string;
  goal: string;
  status: string;
  requested_by: string;
  hop: number;
  correlation_id: string | null;
  source_event_id: string | null;
  workflow_id: string;
}

const rowsOf = async <T extends pg.QueryResultRow>(
  pool: pg.Pool,
  userId: string,
  sql: string,
  params: unknown[],
): Promise<T[]> => {
  const res = await withUserContext(pool, userId, (c) => c.query<T>(sql, params));
  return res.rows;
};

/** The user's agent_message rows, oldest first; optionally only those sent by one agent. */
export const agentMessages = (
  runtime: pg.Pool,
  userId: string,
  senderAgentId?: string,
): Promise<AgentMessageRow[]> =>
  rowsOf<AgentMessageRow>(
    runtime,
    userId,
    `SELECT id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id, in_reply_to,
            idempotency_key, hop, sender_task_id, text, priority, event_id, room_id
       FROM runtime.agent_message
      WHERE user_id = $1 AND ($2::text IS NULL OR sender_agent_id = $2) ORDER BY id`,
    [userId, senderAgentId ?? null],
  );

/** The user's events of one type (e.g. 'agent.message', 'agent.message.dropped'), oldest first. */
export const eventsByType = (
  runtime: pg.Pool,
  userId: string,
  type: string,
): Promise<EventLogRow[]> =>
  rowsOf<EventLogRow>(
    runtime,
    userId,
    `SELECT id, agent_id, task_id, type, payload, source, trust FROM event_log.event
      WHERE user_id = $1 AND type = $2 ORDER BY id`,
    [userId, type],
  );

/** The user's tasks owned by one agent, oldest first. */
export const tasksOwnedBy = (
  runtime: pg.Pool,
  userId: string,
  ownerAgentId: string,
): Promise<TaskRow[]> =>
  rowsOf<TaskRow>(
    runtime,
    userId,
    `SELECT id, owner_agent_id, goal, status, requested_by, hop, correlation_id, source_event_id,
            workflow_id
       FROM runtime.task WHERE user_id = $1 AND owner_agent_id = $2 ORDER BY id`,
    [userId, ownerAgentId],
  );

/** Tasks created from one source event (the recipient task of an agent.message event, say). */
export const tasksFromEvent = (
  runtime: pg.Pool,
  userId: string,
  sourceEventId: string,
): Promise<TaskRow[]> =>
  rowsOf<TaskRow>(
    runtime,
    userId,
    `SELECT id, owner_agent_id, goal, status, requested_by, hop, correlation_id, source_event_id,
            workflow_id
       FROM runtime.task WHERE user_id = $1 AND source_event_id = $2 ORDER BY id`,
    [userId, sourceEventId],
  );

/** Subscriber cursor position (runtime.subscription_cursor has no RLS); null if unset. */
export async function cursorOf(pool: pg.Pool, name: string): Promise<string | null> {
  const r = await pool.query<{ last_event_id: string | null }>(
    'SELECT last_event_id FROM runtime.subscription_cursor WHERE name = $1',
    [name],
  );
  return r.rows[0]?.last_event_id ?? null;
}

/** Delete subscriber cursors (admin only: runtime_service cannot DELETE); also rewinds them. */
export async function deleteCursors(admin: pg.Pool, names: string[]): Promise<void> {
  await admin.query('DELETE FROM runtime.subscription_cursor WHERE name = ANY($1)', [names]);
}

/** Cursor names for this run's subscribers, unique so a shared DB never leaks between runs. */
export const cursorNames = (suffix: string): { router: string; agentMessages: string } => ({
  router: `e2e-router-${suffix}`,
  agentMessages: `e2e-agent-message-${suffix}`,
});

/**
 * A cheap summary of what the code under test writes (agent messages, events, tasks), for
 * `drainUntilStable` and "nothing was written" checks. Sender tasks seeded by `seedTask` are
 * test setup and not counted, so a rejected `sendAs` does not look like a write.
 */
export async function stateFingerprint(
  runtime: pg.Pool,
  userIds: readonly string[],
): Promise<string> {
  const sql = `SELECT (SELECT count(*) FROM runtime.agent_message WHERE user_id = $1)::int
            + (SELECT count(*) FROM runtime.task WHERE user_id = $1 AND goal IS DISTINCT FROM $2)::int
            + (SELECT count(*) FROM event_log.event WHERE user_id = $1)::int AS n`;
  const counts = await Promise.all(
    userIds.map((id) => rowsOf<{ n: number }>(runtime, id, sql, [id, SENDER_TASK_GOAL])),
  );
  return counts.map((r) => r[0]?.n ?? 0).join(',');
}

export * from './agent-message-e2e-platform-harness.js';

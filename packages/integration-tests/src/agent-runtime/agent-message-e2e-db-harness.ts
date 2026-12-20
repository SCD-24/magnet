import { withUserContext } from '@magnet/db';
import type { SendAgentMessageInput, SendAgentMessageResult } from '@magnet/runtime-contracts';
import pg from 'pg';
import { monotonicFactory, ulid } from 'ulid';
import { insertAgentRows } from './registry-agent-harness.js';

export interface E2ePools {
  admin: pg.Pool;
  runtime: pg.Pool;
  reader: pg.Pool;
  close(): Promise<void>;
}

export const e2eDatabaseUrl = (): string | undefined => process.env['DATABASE_URL'] || undefined;

const poolAs = (url: string, role?: string): pg.Pool => {
  const pool = new pg.Pool({ connectionString: url });
  pool.on('error', () => undefined);
  if (role !== undefined) pool.on('connect', (c) => void c.query(`SET ROLE ${role}`));
  return pool;
};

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

export interface AgentFixture {
  id: string;
  handle: string;
  ownerId: string;
}

export interface UserFixture<A extends string> {
  id: string;
  agents: Record<A, AgentFixture>;
}

export interface E2eFixtures {
  u: UserFixture<'x' | 'y' | 'z'>;
  v: UserFixture<'w'>;
  suffix: string;
  userIds: [string, string];
}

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
    for (const a of Object.values(agents)) await insertAgentRows(c, a);
    const first = Object.values(agents)[0];
    await c.query('UPDATE registry."user" SET default_agent_id = $1 WHERE id = $2', [
      first?.id,
      id,
    ]);
  });
  return agents;
}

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

export interface UserMessageSeed {
  userId: string;
  threadId?: string;
  text?: string;
  targetAgentId?: string;
  mentions?: string[];
}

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

export interface TaskSeed {
  userId: string;
  ownerAgentId: string;
  hop?: number;
  correlationId?: string | null;
  taskId?: string;
}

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

export const SENDER_TASK_GOAL = 'e2e sender task';

export type SendActivity = (input: SendAgentMessageInput) => Promise<SendAgentMessageResult>;

export interface SendAsOptions {
  requestId?: string;
  taskId?: string;
  extra?: Record<string, string>;
  definitionVersion?: string;
}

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
  room_id: string | null;
}

export interface EventLogRow {
  id: string;
  agent_id: string | null;
  task_id: string | null;
  type: string;
  payload: Record<string, unknown>;
  source: string;
  trust: string;
}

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

export async function cursorOf(pool: pg.Pool, name: string): Promise<string | null> {
  const r = await pool.query<{ last_event_id: string | null }>(
    'SELECT last_event_id FROM runtime.subscription_cursor WHERE name = $1',
    [name],
  );
  return r.rows[0]?.last_event_id ?? null;
}

export async function deleteCursors(admin: pg.Pool, names: string[]): Promise<void> {
  await admin.query('DELETE FROM runtime.subscription_cursor WHERE name = ANY($1)', [names]);
}

export const cursorNames = (suffix: string): { router: string; agentMessages: string } => ({
  router: `e2e-router-${suffix}`,
  agentMessages: `e2e-agent-message-${suffix}`,
});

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

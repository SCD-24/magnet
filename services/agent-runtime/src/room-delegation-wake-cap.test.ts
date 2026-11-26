import { DEFAULT_AGENT_MESSAGE_LIMITS } from '@magnet/runtime-contracts';
import type { MessageReceivedPayload } from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import { createDelegatedTask, wakeAgent } from './agent-wake.js';
import { wakeOf } from './room-reply-subscriber.js';
import { resolveReplyTargets, resolveRoomTargets } from './room-routing.js';
import type { RoomInfo } from './room-routing.js';
import { createTask } from './routing.js';
import type { RoutingDeps } from './routing.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const LEAD = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const A = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const B = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
/** The room message that starts the conversation: its event id is the correlation id. */
const MSG = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const HANDLES: Record<string, string> = { lead: LEAD, a: A, b: B };
const { maxWakesPerCorrelation: BACKSTOP } = DEFAULT_AGENT_MESSAGE_LIMITS;
const COUNT_CORRELATION_TASKS = `SELECT count(*)::int AS n FROM runtime.task t
  WHERE t.correlation_id = $1
    AND NOT EXISTS (SELECT 1 FROM runtime.sub_agent s WHERE s.child_task_id = t.id)`;

/** A 3-member room led by LEAD. */
const room: RoomInfo = {
  id: ROOM,
  leadAgentId: LEAD,
  archived: false,
  members: [LEAD, A, B].map((agentId) => ({ agentId, wake: 'mention' })),
};

interface Row {
  id: string;
  source: string;
  owner: string;
  correlation: string | null;
  parent: string | null;
}

/**
 * A pool holding runtime.task rows, answering the routing reads the way the SQL does: the
 * conversation count is every task with the correlation id, delegated or not (this store holds
 * no sub-agent child task, the one kind the count leaves out; see sub-agent-wake-cap.db.test.ts).
 */
function taskStore() {
  const tasks: Row[] = [];
  const dropped: Record<string, unknown>[] = [];
  const find = (p: unknown[]) => tasks.filter((t) => t.source === p[0] && t.owner === p[1]);
  const run = (sql: string, p: unknown[] = []) => {
    // Exactly the routing count: a changed filter is not answered, and the backstop test fails.
    if (sql === COUNT_CORRELATION_TASKS) {
      return [{ n: tasks.filter((t) => t.correlation === p[0]).length }];
    }
    if (sql.startsWith('SELECT id, parent_task_id FROM runtime.task')) {
      return find(p).map((t) => ({ id: t.id, parent_task_id: t.parent }));
    }
    if (sql.startsWith('SELECT id, unattended FROM runtime.task'))
      return find(p).map((t) => ({ id: t.id, unattended: false }));
    if (sql.startsWith('INSERT INTO runtime.task')) {
      const delegated = sql.includes('parent_task_id');
      const [id, owner] = p as [string, string];
      const source = String(delegated ? p[6] : p[5]);
      if (find([source, owner]).length > 0) return [];
      const correlation = (delegated ? p[9] : p[8]) as string | null;
      tasks.push({ id, source, owner, correlation, parent: delegated ? String(p[11]) : null });
      return [{ id }];
    }
    if (sql.startsWith('INSERT INTO event_log.event') && p[3] === 'agent.message.dropped') {
      dropped.push(JSON.parse(String(p[4])) as Record<string, unknown>);
    }
    return [];
  };
  const query = vi.fn((sql: string, p?: unknown[]) => {
    const rows = run(sql, p);
    return Promise.resolve({ rows, rowCount: rows.length });
  });
  const client = { query, release: vi.fn() };
  const pool = { query, connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  return { pool, client, tasks, dropped };
}

function setup() {
  const store = taskStore();
  const deps: RoutingDeps = {
    pool: store.pool,
    agents: {
      getAgent: vi.fn((r: { agentId: string }) =>
        Promise.resolve({ id: r.agentId, definitionVersion: '1' }),
      ),
      resolveHandle: vi.fn(),
      getDefaultAgent: vi.fn(),
    },
    temporal: { workflow: { start: vi.fn().mockResolvedValue({}) } },
    logger: createLogger('test', 'silent'),
    newId: ulid,
  };
  return { deps, ...store };
}

const lookup = (h: string) => Promise.resolve(HANDLES[h]);
const roomMessage = (text: string, mentions: string[]): MessageReceivedPayload =>
  ({ threadId: ROOM, text, mentions }) as MessageReceivedPayload;

/** The room message's lead task and the lead's delegations to A and B. */
async function leadDelegatesToBoth(s: ReturnType<typeof setup>): Promise<string> {
  const row = { id: MSG, user_id: USER, payload: {} };
  await createTask(s.deps, row, roomMessage('plan the launch', []), LEAD, MSG);
  const leadTask = s.tasks[0]?.id ?? '';
  for (const member of [A, B]) {
    const event = { id: ulid(), user_id: USER, payload: {} };
    await createDelegatedTask(s.client as unknown as pg.PoolClient, s.deps, {
      ...{ row: event, senderAgentId: LEAD, recipientAgentId: member, parentTaskId: leadTask },
      ...{ delegationDepth: 1, hop: 1, correlationId: MSG, threadId: event.id },
      definitionVersion: 1,
    });
  }
  return leadTask;
}

/** A room @mention wake in the conversation, from the lead's reply `replyId`. */
function mentionWake(leadTask: string, replyId: string, member: string) {
  const row = { id: replyId, user_id: USER, payload: {} };
  const reply = { taskId: leadTask, threadId: ROOM, agentId: LEAD, text: 'over to you' };
  const target = { agentId: member, hop: 1, correlationId: MSG };
  return wakeOf(row, reply, target, { maxWakes: BACKSTOP });
}

describe('room delegation and the wake caps', () => {
  it('two delegations neither use up nor narrow the room wakes that follow', async () => {
    const s = setup();
    const leadTask = await leadDelegatesToBoth(s);
    expect(s.tasks.filter((t) => t.parent === leadTask).map((t) => t.owner)).toEqual([A, B]);
    // The lead's reply hands off to both members: the room cap (3) wakes both.
    const replyId = ulid();
    const ctx = { room, eventId: replyId };
    const reply = { senderAgentId: LEAD, text: '@a and @b, over to you' };
    expect(await resolveReplyTargets(s.deps, USER, reply, ctx, lookup)).toEqual([A, B]);
    for (const member of [A, B]) await wakeAgent(s.deps, mentionWake(leadTask, replyId, member));
    // A user @mention of a member in the same room still wakes that member.
    const post = { id: ulid(), user_id: USER, payload: {} };
    const payload = roomMessage('@a one more thing', ['a']);
    const { targets } = await resolveRoomTargets(
      s.deps,
      USER,
      payload,
      { room, eventId: post.id },
      lookup,
    );
    expect(targets).toEqual([A]);
    await createTask(s.deps, post, payload, A, post.id);
    expect(s.tasks.filter((t) => t.source === post.id).map((t) => t.owner)).toEqual([A]);
    expect(s.dropped).toEqual([]);
  });

  it('the per-conversation backstop still counts the delegated tasks', async () => {
    const s = setup();
    const leadTask = await leadDelegatesToBoth(s);
    // 1 room task + 2 delegated + 7 mention wakes = the backstop of 10.
    const fill = BACKSTOP - s.tasks.length;
    for (let i = 0; i < fill; i += 1) {
      await wakeAgent(s.deps, mentionWake(leadTask, ulid(), i % 2 === 0 ? A : B));
    }
    expect(s.tasks.filter((t) => t.correlation === MSG)).toHaveLength(BACKSTOP);
    await wakeAgent(s.deps, mentionWake(leadTask, ulid(), A));
    expect(s.tasks).toHaveLength(BACKSTOP);
    expect(s.dropped.map((d) => [d['reason'], d['limit']])).toEqual([['wake_limit', BACKSTOP]]);
  });
});

import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { MAX_WAKE_CHAIN, returnSourceOf } from './agent-reply-source.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

/**
 * #1428 P2: the walk from a wake_when continuation up to the agent message that started its chain,
 * read as runtime_service under row-level security (the unit tests use a fake pool): the
 * parent_task_id column is readable, and neither another tenant's nor another agent's task is
 * followed.
 */
describe.skipIf(!DATABASE_URL)('return source of a wake continuation (postgres)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const otherUserId = ulid();
  const lead = ulid();
  const member = ulid();
  const otherMember = ulid();
  const otherUserMember = ulid();
  const leadThread = ulid();
  const delegationId = ulid();
  const delegationEvent = ulid();
  const child = ulid();

  const insertTask = (
    c: pg.PoolClient,
    t: { id: string; user: string; owner: string; parent: string | null; source: string },
  ): Promise<unknown> =>
    c.query(
      `INSERT INTO runtime.task
         (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
          source_event_id, requested_by, hop, parent_task_id)
       VALUES ($1, $2, 'wake return test', 'completed', $3, $4, 'normal', 0, $5, 'agent', 1, $6)`,
      [t.id, t.owner, `wf-${t.id}`, t.user, t.source, t.parent],
    );

  const insertEvent = (
    c: pg.PoolClient,
    e: { id: string; user: string; type: string; trust: string; source: string; payload: object },
  ): Promise<unknown> =>
    c.query(
      `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
       VALUES ($1, NULL, NULL, $2, $3, now(), $4, $5, $6)`,
      [e.id, e.type, JSON.stringify(e.payload), e.user, e.source, e.trust],
    );

  const wakeOf = (agent: string, registrant: string) => ({
    ...{ wakeId: ulid(), vmId: ulid(), agentId: agent, taskId: registrant },
    ...{ kind: 'program', reason: 'condition', firedAt: 1, note: 'n' },
  });

  /** A wake task of `owner` continuing `parent`, in `user`'s tenant. */
  const wakeTask = async (
    user: string,
    owner: string,
    parent: string,
    trust = 'system',
  ): Promise<string> => {
    const id = ulid();
    const eventId = ulid();
    await withUserContext(admin, user, async (c) => {
      const payload = wakeOf(owner, parent);
      const wake = { id: eventId, user, type: 'computer.wake_fired', trust, payload };
      await insertEvent(c, { ...wake, source: 'computer-runtime' });
      await insertTask(c, { id, user, owner, parent, source: eventId });
    });
    return id;
  };

  const sourceOf = (user: string, taskId: string, agentId: string) =>
    returnSourceOf(
      { pool: runtime },
      { id: ulid(), user_id: user, payload: {} },
      { taskId, agentId },
    );

  beforeAll(async () => {
    for (const [id, name] of [
      [userId, 'wa'],
      [otherUserId, 'wb'],
    ] as const) {
      await withUserContext(admin, id, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          id,
          `${name}-${id}`,
        ]),
      );
    }
    await withUserContext(admin, userId, async (c) => {
      for (const id of [lead, member, otherMember]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, userId],
        );
      }
    });
    await withUserContext(admin, otherUserId, (c) =>
      c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        otherUserMember,
        otherUserId,
      ]),
    );
    // The delegation message that started the member's child task, and that child task.
    await withUserContext(admin, userId, async (c) => {
      const payload = {
        ...{ messageId: delegationId, userId, senderAgentId: lead, recipientAgentId: member },
        ...{ threadId: delegationId, correlationId: ulid(), idempotencyKey: `k-${delegationId}` },
        ...{ hop: 1, senderTaskId: ulid(), priority: 'normal', kind: 'delegation' },
        senderThreadId: leadThread,
      };
      const event = { id: delegationEvent, user: userId, type: 'agent.message', payload };
      await insertEvent(c, { ...event, trust: 'untrusted', source: `agent:${lead}` });
      await insertTask(c, {
        ...{ id: child, user: userId, owner: member, parent: null },
        source: delegationEvent,
      });
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  it('finds the delegation of the child that a wake continued, as runtime_service', async () => {
    const wake = await wakeTask(userId, member, child);
    const found = await sourceOf(userId, wake, member);
    expect(found).toMatchObject({ continuation: true, sourceEventId: expect.any(String) });
    expect(found?.source).toMatchObject({ messageId: delegationId, kind: 'delegation' });
    expect(found?.source.senderThreadId).toBe(leadThread);
  });

  it('answers a delegated child itself with nothing (its result goes back through the workflow)', async () => {
    expect(await sourceOf(userId, child, member)).toBeUndefined();
  });

  it('follows a chain of wakes up to the limit and not beyond it', async () => {
    let tip = child;
    for (let n = 1; n <= MAX_WAKE_CHAIN; n += 1) tip = await wakeTask(userId, member, tip);
    expect(await sourceOf(userId, tip, member)).toBeDefined();
    const over = await wakeTask(userId, member, tip);
    expect(await sourceOf(userId, over, member)).toBeUndefined();
  });

  it('does not accept a wake firing that is not system-trusted', async () => {
    // Only the trust predicate of the query refuses this: type, owner and tenant all match.
    const wake = await wakeTask(userId, member, child, 'untrusted');
    expect(await sourceOf(userId, wake, member)).toBeUndefined();
  });

  it('does not accept an agent message that is not untrusted', async () => {
    const forged = ulid();
    const forgedTask = ulid();
    await withUserContext(admin, userId, async (c) => {
      const payload = {
        ...{ messageId: forged, userId, senderAgentId: lead, recipientAgentId: member },
        ...{ threadId: forged, correlationId: ulid(), idempotencyKey: `k-${forged}` },
        ...{ hop: 1, senderTaskId: ulid(), priority: 'normal', kind: 'delegation' },
        senderThreadId: leadThread,
      };
      const event = { id: forged, user: userId, type: 'agent.message', payload };
      await insertEvent(c, { ...event, trust: 'system', source: `agent:${lead}` });
      await insertTask(c, {
        ...{ id: forgedTask, user: userId, owner: member, parent: null },
        source: forged,
      });
    });
    const wake = await wakeTask(userId, member, forgedTask);
    expect(await sourceOf(userId, wake, member)).toBeUndefined();
  });

  it("does not follow another agent's task", async () => {
    const wake = await wakeTask(userId, member, child);
    expect(await sourceOf(userId, wake, otherMember)).toBeUndefined();
    const stranger = await wakeTask(userId, otherMember, child);
    expect(await sourceOf(userId, stranger, otherMember)).toBeUndefined();
  });

  it('does not follow a parent task of another agent of the same user, even when its source is addressed to this agent', async () => {
    // Only the owner binding of the query refuses this: the message check alone would accept it.
    const foreignParent = ulid();
    await withUserContext(admin, userId, (c) =>
      insertTask(c, {
        ...{ id: foreignParent, user: userId, owner: otherMember, parent: null },
        source: delegationEvent,
      }),
    );
    const wake = await wakeTask(userId, member, foreignParent);
    expect(await sourceOf(userId, wake, member)).toBeUndefined();
  });

  it("does not cross to another tenant's task, in either direction", async () => {
    const wake = await wakeTask(userId, member, child);
    // The answering event names another tenant: RLS hides the whole chain.
    expect(await sourceOf(otherUserId, wake, member)).toBeUndefined();
    // A wake in another tenant whose parent id is this tenant's child: the parent is not visible.
    const foreign = await wakeTask(otherUserId, otherUserMember, child);
    expect(await sourceOf(otherUserId, foreign, otherUserMember)).toBeUndefined();
  });
});

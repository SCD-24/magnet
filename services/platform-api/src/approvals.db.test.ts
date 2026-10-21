import { createPool, withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { useApprovalsServer } from './approvals-harness.js';

const USER_A = ulid();
const USER_B = ulid();
const hasDb = Boolean(process.env.DATABASE_URL);
const pool = createPool(process.env.DATABASE_URL ?? '');
const { decideApproval, post, get } = useApprovalsServer(pool, { a: USER_A, b: USER_B });
const ok = { approve: true, actionHash: 'abc' };

afterAll(async () => {
  if (hasDb) await pool.end();
});

const ACTION = { tool_ref: 't', destination: 'https://d', arguments: { k: 1 } };

async function seed(userId: string, threadId: string, status = 'pending'): Promise<string> {
  const id = ulid();
  const taskId = ulid();
  await withUserContext(pool, userId, async (c) => {
    await c.query(
      `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, task_id, source, trust)
       VALUES ($1, 'task.created', $2, now(), $3, $4, 'agent-runtime', 'system')`,
      [ulid(), JSON.stringify({ threadId }), userId, taskId],
    );
    await c.query(
      `INSERT INTO policy.approval (id, task_id, agent_id, action, status, expires_at, user_id,
         action_hash, risk_class)
       VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour', $6, '\\x0a0b', 'write')`,
      [id, taskId, ulid(), JSON.stringify(ACTION), status, userId],
    );
  });
  return id;
}

/** Like seed(), but omits `status` so the column default applies. */
async function seedWithoutStatus(userId: string, threadId: string): Promise<string> {
  const id = ulid();
  const taskId = ulid();
  await withUserContext(pool, userId, async (c) => {
    await c.query(
      `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, task_id, source, trust)
       VALUES ($1, 'task.created', $2, now(), $3, $4, 'agent-runtime', 'system')`,
      [ulid(), JSON.stringify({ threadId }), userId, taskId],
    );
    await c.query(
      `INSERT INTO policy.approval (id, task_id, agent_id, action, expires_at, user_id,
         action_hash, risk_class)
       VALUES ($1, $2, $3, $4, now() + interval '1 hour', $5, '\\x0a0b', 'write')`,
      [id, taskId, ulid(), JSON.stringify(ACTION), userId],
    );
  });
  return id;
}

type Page = {
  approvals: {
    id: string;
    threadId: string;
    actionHash: string;
    action: unknown;
    status: string;
  }[];
  nextAfter: string | null;
};

describe.skipIf(!hasDb)('GET /v1/approvals (requires DATABASE_URL)', () => {
  it('lists pending only, filters by thread, paginates and isolates users', async () => {
    const thread = ulid();
    const first = await seed(USER_A, thread);
    const second = await seed(USER_A, thread);
    await seed(USER_A, thread, 'approved');
    await seed(USER_A, ulid());
    await seed(USER_B, thread);
    const body = (await (await get(`/v1/approvals?threadId=${thread}`)).json()) as Page;
    expect(body.approvals.map((a) => a.id)).toEqual([first, second]);
    expect(body.approvals[0]?.actionHash).toBe('0a0b');
    expect(body.approvals[0]?.action).toEqual({
      toolRef: 't',
      destination: 'https://d',
      arguments: { k: 1 },
    });
    expect(body.nextAfter).toBeNull();
    const page = (await (await get(`/v1/approvals?threadId=${thread}&limit=1`)).json()) as Page;
    expect(page.nextAfter).toBe(first);
    const rest = await get(`/v1/approvals?threadId=${thread}&after=${first}`);
    const next = (await rest.json()) as Page;
    expect(next.approvals.map((a) => a.id)).toEqual([second]);
    const approved = await get(`/v1/approvals?threadId=${thread}&status=approved`);
    const done = (await approved.json()) as Page;
    expect(done.approvals).toHaveLength(1);
  });

  it('returns one row per approval even with duplicate task.created events', async () => {
    const thread = ulid();
    const id = await seed(USER_A, thread);
    await withUserContext(pool, USER_A, async (c) => {
      await c.query(
        `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, task_id, source, trust)
         SELECT $1, 'task.created', $2, now(), $3, task_id, 'agent-runtime', 'system'
         FROM policy.approval WHERE id = $4`,
        [ulid(), JSON.stringify({ threadId: thread }), USER_A, id],
      );
    });
    const body = (await (await get(`/v1/approvals?threadId=${thread}`)).json()) as Page;
    expect(body.approvals.map((a) => a.id)).toEqual([id]);
  });

  it('lists an approval inserted without status as pending, isolated per user', async () => {
    const thread = ulid();
    const id = await seedWithoutStatus(USER_A, thread);
    const mine = (await (await get(`/v1/approvals?threadId=${thread}`)).json()) as Page;
    expect(mine.approvals.map((a) => [a.id, a.status])).toEqual([[id, 'pending']]);
    const theirs = (await (await get(`/v1/approvals?threadId=${thread}`, 'b')).json()) as Page;
    expect(theirs.approvals).toEqual([]);
    decideApproval.mockResolvedValue({ approved: true });
    const res = await post(id, ok);
    expect(await res.json()).toEqual({ approved: true, ruleId: null });
    expect(decideApproval).toHaveBeenCalledWith(expect.objectContaining({ approvalId: id }));
  });
});

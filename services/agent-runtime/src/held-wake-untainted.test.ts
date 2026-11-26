import { Outcome } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { ChannelTaskInput } from './delivery-types.js';
import { createHeldWakeApprovalSubscriber } from './held-wake-approval-subscriber.js';
import { A, APPROVAL, CORR, REPLY, ROOM, SENDER, TASK, USER } from './room-reply-harness.js';
import { RECIPIENT_VERSION, droppedReasons, guardOf, route } from './room-reply-harness.js';

const TEXT = 'over to @a';
const REPLY_PAYLOAD = { taskId: TASK, threadId: ROOM, agentId: SENDER, text: TEXT };

/** Phase 1: the room-reply router asks the Guard about an UNTAINTED mention and is told ASK. */
async function holdUntainted() {
  const g = guardOf(Outcome.ASK);
  const r = await route(TEXT, { guard: g.guard });
  return { r, g, held: r.events.find((e) => e.type === 'agent.message.dropped')?.payload };
}

/** Phase 2 fakes: the approval decision, the held row, its source reply, the room and tasks. */
function decideDeps(held: unknown, approved: boolean, guard: ReturnType<typeof guardOf>) {
  const tasks: unknown[][] = [];
  const decision = { approval_id: APPROVAL, approved, decided_by: USER, request_id: 'RQ' };
  const rows = [{ id: '01ARZ3NDEKTSV4RRFFQ69G5FC0', user_id: USER, payload: decision }];
  const run = (sql: string, params: unknown[] = []): Promise<unknown> => {
    if (sql.includes("type = 'approval.decided'")) return Promise.resolve({ rows });
    if (sql.includes("payload->>'approvalId'"))
      return Promise.resolve({ rows: [{ payload: held }] });
    if (sql.includes("type = 'agent.reply'")) {
      return Promise.resolve({ rows: [{ id: REPLY, user_id: USER, payload: REPLY_PAYLOAD }] });
    }
    if (sql.includes('FROM runtime.room_member')) {
      const members = [SENDER, A].map((agent_id) => ({ agent_id, wake: 'mention' }));
      return Promise.resolve({ rows: members });
    }
    if (sql.includes('FROM runtime.room WHERE')) {
      return Promise.resolve({ rows: [{ lead_agent_id: null, archived_at: null }] });
    }
    if (
      !sql.startsWith('INSERT INTO runtime.task') &&
      sql.includes('FROM runtime.task') &&
      sql.includes('hop, correlation_id')
    ) {
      const parent = { hop: 0, correlation_id: CORR, definition_version: 7 };
      return Promise.resolve({ rows: [parent] });
    }
    if (sql.includes('count(*)')) return Promise.resolve({ rows: [{ n: 0 }] });
    if (sql.startsWith('INSERT INTO runtime.task')) {
      tasks.push(params);
      return Promise.resolve({ rows: [{ id: TASK }] });
    }
    return Promise.resolve({ rows: [] });
  };
  const client = { query: run, release: vi.fn() };
  const pool = { query: run, connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  const start = vi.fn().mockResolvedValue({});
  const agent = { id: A, definitionVersion: String(RECIPIENT_VERSION) };
  const deps = {
    pool,
    listenClientFactory: () => Promise.reject(new Error('unused')),
    agents: {
      getAgent: vi.fn().mockResolvedValue(agent),
      resolveHandle: vi.fn(),
      getDefaultAgent: vi.fn(),
    },
    temporal: { workflow: { start } },
    logger: createLogger('test', 'silent'),
    newId: () => TASK,
    guard: guard.guard,
  };
  return { deps, tasks, start };
}

describe('an untainted wake the Guard holds with an approval', () => {
  it('is held as taint_held, not guard_denied, naming its approval and carrying no taint', async () => {
    const { r, g, held } = await holdUntainted();
    expect(g.proposals).toHaveLength(1);
    expect(g.proposals[0]).toMatchObject({ taint: [], destination: `agent:${A}` });
    expect(droppedReasons(r)).toEqual(['taint_held']);
    expect(held).toMatchObject({ recipientAgentId: A, approvalId: APPROVAL, messageId: REPLY });
    expect(r.tasks).toEqual([]);
    expect(r.start).not.toHaveBeenCalled();
  });

  it('wakes the agent once approved, with no taint added', async () => {
    const { held } = await holdUntainted();
    const allow = guardOf(Outcome.ALLOW);
    const d = decideDeps(held, true, allow);
    await createHeldWakeApprovalSubscriber(d.deps).drain();
    expect(allow.proposals).toHaveLength(1);
    expect(allow.proposals[0]).toMatchObject({ taint: [], destination: `agent:${A}` });
    expect(d.tasks).toHaveLength(1);
    expect(d.start).toHaveBeenCalledTimes(1);
    const input = (d.start.mock.calls[0]?.[1] as { args: [ChannelTaskInput] }).args[0];
    expect(input).toMatchObject({ ownerAgentId: A, sourceEventId: REPLY });
    expect(input).not.toHaveProperty('taint');
  });

  it('wakes nobody when denied', async () => {
    const { held } = await holdUntainted();
    const allow = guardOf(Outcome.ALLOW);
    const d = decideDeps(held, false, allow);
    await createHeldWakeApprovalSubscriber(d.deps).drain();
    expect(allow.proposals).toEqual([]);
    expect(d.tasks).toEqual([]);
    expect(d.start).not.toHaveBeenCalled();
  });
});

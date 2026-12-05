import { Outcome } from '@magnet/guard-proto';
import { AGENT_REPLY_VIA_ROOM_POST } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { deriveRequestId } from './agent-message-recipients.js';
import { returnApprovedAnswer } from './agent-reply-return.js';
import { MAX_WAKE_CHAIN } from './agent-reply-source.js';
import {
  CHILD,
  MESSAGE,
  SENDER_THREAD,
  SOURCE,
  SOURCE_EVENT,
  run,
  wakePayload,
} from './agent-reply-return-harness.js';
import type { Opts, TaskRow } from './agent-reply-return-harness.js';
import { A, B, SENDER, TASK, USER, droppedReasons, guardOf } from './room-reply-harness.js';

const OTHER_USER = `${USER.slice(0, 25)}Z`;

/** Event and task ids of the wake tasks in a chain: distinct, ulid-shaped. */
const wakeEvent = (n: number): string => `01ARZ3NDEKTSV4RRFFQ69G6${String(n).padStart(3, '0')}`;
const taskId = (n: number): string => `01ARZ3NDEKTSV4RRFFQ69G7${String(n).padStart(3, '0')}`;

/** A task that a wake_when firing started, continuing `registrant`. */
function wakeTask(n: number, registrant: string, over: Partial<TaskRow> = {}): TaskRow {
  const payload = wakePayload(registrant);
  return {
    type: 'computer.wake_fired',
    eventId: wakeEvent(n),
    payload,
    parent: registrant,
    ...over,
  };
}

/** The delegated child: started by the lead's delegation message (kind delegation). */
function delegated(over: Record<string, unknown> = {}): TaskRow {
  const payload = { ...SOURCE, kind: 'delegation', ...over };
  return { type: 'agent.message', eventId: SOURCE_EVENT, payload, parent: SENDER };
}

/** The task of a direct ask (a plain first message). */
function direct(): TaskRow {
  return { type: 'agent.message', eventId: SOURCE_EVENT, payload: { ...SOURCE }, parent: SENDER };
}

/** TASK is a wake continuation of CHILD, which `child`'s message started. */
function continuation(child: TaskRow): Opts {
  return { tasks: { [TASK]: wakeTask(1, CHILD), [CHILD]: child } };
}

/** A chain of `wakes` wake tasks from TASK up to CHILD, which a delegation started. */
function chain(wakes: number): Opts {
  const tasks: Record<string, TaskRow> = { [CHILD]: delegated() };
  for (let n = 1; n <= wakes; n += 1) {
    tasks[n === 1 ? TASK : taskId(n)] = wakeTask(n, n === wakes ? CHILD : taskId(n + 1));
  }
  return { tasks };
}

const allow = () => guardOf(Outcome.ALLOW);

describe('agent reply return: a wake_when continuation (#1428 P2)', () => {
  it('returns a delegated child continuation once, to the lead thread, in reply to the delegation', async () => {
    const g = allow();
    const r = await run({ guard: g.guard, ...continuation(delegated({ hop: 1 })), drains: 2 });
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]).toMatchObject({
      ...{ sender: A, recipient: SENDER, threadId: SENDER_THREAD, roomId: null },
      ...{ inReplyTo: MESSAGE, hop: 2, senderTaskId: TASK },
      key: deriveRequestId(wakeEvent(1), SENDER),
    });
    expect(r.messages[0]?.text).toBe(
      `Later answer from @${A} to the task you delegated (after a wait):\n\nthe answer is 42`,
    );
    // A replay finds the return written: no second message, no second Guard call.
    expect(r.sent).toHaveLength(1);
    expect(g.proposals).toHaveLength(1);
    expect(g.proposals[0]).toMatchObject({ destination: `agent:${SENDER}`, taint: [] });
  });

  it('returns a continuation of a direct ask', async () => {
    const r = await run({ guard: allow().guard, ...continuation(direct()) });
    expect(r.messages.map((m) => [m.recipient, m.inReplyTo, m.threadId])).toEqual([
      [SENDER, MESSAGE, SENDER_THREAD],
    ]);
  });

  it('a delegation is never returned as a plain reply (the workflow returns its result)', async () => {
    const g = allow();
    const r = await run({ guard: g.guard, source: { kind: 'delegation' } });
    expect(r.messages).toEqual([]);
    expect(g.proposals).toEqual([]);
  });

  it('a delegation that names no lead thread is not returned', async () => {
    const r = await run({
      guard: allow().guard,
      ...continuation(delegated({ senderThreadId: undefined })),
    });
    expect(r.messages).toEqual([]);
  });

  it('a continuation of a room-woken task is not returned', async () => {
    const room = { ...direct(), payload: { ...SOURCE, roomId: SENDER_THREAD } };
    const r = await run({ guard: allow().guard, ...continuation(room) });
    expect(r.messages).toEqual([]);
  });

  it('a continuation of a task no agent message started is not returned', async () => {
    const root: TaskRow = { ...wakeTask(8, taskId(9)), parent: null };
    const r = await run({ guard: allow().guard, ...continuation(root) });
    expect(r.messages).toEqual([]);
  });

  it('follows a chain of wakes up to the limit, and not beyond it', async () => {
    const within = await run({ guard: allow().guard, ...chain(MAX_WAKE_CHAIN) });
    expect(within.messages).toHaveLength(1);
    // The request id is that of the answering task's own wake, so each continuation returns once.
    expect(within.messages[0]?.key).toBe(deriveRequestId(wakeEvent(1), SENDER));
    const over = await run({ guard: allow().guard, ...chain(MAX_WAKE_CHAIN + 1) });
    expect(over.messages).toEqual([]);
    expect(over.events).toEqual([]);
  });

  it('a wake that does not continue its own parent task is not followed', async () => {
    const forged = wakeTask(1, CHILD, { parent: taskId(5) });
    const tasks = { [TASK]: forged, [taskId(5)]: delegated(), [CHILD]: delegated() };
    const r = await run({ guard: allow().guard, tasks });
    expect(r.messages).toEqual([]);
  });

  it('a wake registered by another agent is not followed', async () => {
    const opts = continuation(delegated());
    opts.tasks = {
      ...opts.tasks,
      [TASK]: { ...wakeTask(1, CHILD), payload: wakePayload(CHILD, B) },
    };
    const r = await run({ guard: allow().guard, ...opts });
    expect(r.messages).toEqual([]);
  });

  it("another agent's parent task gives nothing", async () => {
    const r = await run({ guard: allow().guard, ...continuation({ ...delegated(), owner: B }) });
    expect(r.messages).toEqual([]);
    expect(r.events).toEqual([]);
  });

  it("another tenant's parent task gives nothing (cross-tenant)", async () => {
    const child = { ...delegated(), user: OTHER_USER };
    const r = await run({ guard: allow().guard, ...continuation(child) });
    expect(r.messages).toEqual([]);
    expect(r.events).toEqual([]);
  });

  it('a message that names another tenant or recipient is not returned', async () => {
    for (const over of [{ userId: OTHER_USER }, { recipientAgentId: B }]) {
      const r = await run({ guard: allow().guard, ...continuation(delegated(over)) });
      expect(r.messages).toEqual([]);
    }
  });

  it('records a Guard denial as dropped and writes nothing', async () => {
    const r = await run({ guard: guardOf(Outcome.BLOCK).guard, ...continuation(delegated()) });
    expect(r.messages).toEqual([]);
    expect(droppedReasons(r)).toEqual(['guard_denied']);
  });

  it('carries the answering round taint to the Guard and the message', async () => {
    const g = allow();
    const r = await run({ guard: g.guard, taint: ['web'], ...continuation(delegated()) });
    expect(g.proposals[0]).toMatchObject({ taint: ['web'] });
    expect(r.sent[0]).toMatchObject({ taint: ['web'] });
  });

  it('writes nothing into an archived lead thread and asks no Guard', async () => {
    const g = allow();
    const r = await run({
      guard: g.guard,
      archived: [SENDER_THREAD],
      ...continuation(delegated()),
    });
    expect(r.messages).toEqual([]);
    expect(g.proposals).toEqual([]);
  });

  it('over the hop limit records hop_limit and writes nothing', async () => {
    const g = allow();
    const r = await run({ guard: g.guard, ...continuation(delegated({ hop: 3 })) });
    expect(droppedReasons(r)).toEqual(['hop_limit']);
    expect(r.messages).toEqual([]);
    expect(g.proposals).toEqual([]);
  });

  it('keeps the size cap with the fixed line included', async () => {
    const r = await run({ text: 'x'.repeat(20000), ...continuation(delegated()) });
    const text = r.messages[0]?.text ?? '';
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(16384);
    expect(text.startsWith('Later answer from @')).toBe(true);
  });

  it('a failed continuation returns the fixed notice, never the error', async () => {
    const r = await run({ kind: 'failed', handle: 'bee', ...continuation(delegated()) });
    expect(r.messages.map((m) => m.text)).toEqual([
      'Later answer from @bee to the task you delegated (after a wait):\n\n@bee could not answer (the task failed).',
    ]);
    expect(JSON.stringify([r.messages, r.events])).not.toContain('secret-token');
  });

  it('an approved held continuation return is written once', async () => {
    const g = guardOf(Outcome.ASK, Outcome.ALLOW);
    const r = await run({ guard: g.guard, taint: ['web'], ...continuation(delegated()) });
    expect(droppedReasons(r)).toEqual(['taint_held']);
    expect(await returnApprovedAnswer(r.deps, r.row)).toBe(true);
    expect(await returnApprovedAnswer(r.deps, r.row)).toBe(true);
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]?.key).toBe(deriveRequestId(wakeEvent(1), SENDER));
  });

  it('a room post of a continuation is not an answer', async () => {
    const r = await run({
      guard: allow().guard,
      via: AGENT_REPLY_VIA_ROOM_POST,
      ...continuation(delegated()),
    });
    expect(r.messages).toEqual([]);
  });
});

describe('agent reply return: a cancelled wake_when continuation (#1428 P5)', () => {
  it('returns the cancel notice of a delegated child continuation to the lead, once', async () => {
    const g = allow();
    const opts = { kind: 'cancelled' as const, reason: 'user', handle: 'bee', drains: 2 };
    const r = await run({ guard: g.guard, ...opts, ...continuation(delegated({ hop: 1 })) });
    expect(r.messages.map((m) => [m.recipient, m.inReplyTo, m.threadId, m.hop])).toEqual([
      [SENDER, MESSAGE, SENDER_THREAD, 2],
    ]);
    expect(r.messages[0]?.text).toBe(
      'Later answer from @bee to the task you delegated (after a wait):\n\n' +
        '@bee did not answer: its task was cancelled (user).',
    );
    expect(r.messages[0]?.key).toBe(deriveRequestId(wakeEvent(1), SENDER));
    expect(g.proposals).toHaveLength(1);
  });

  it('returns the cancel notice of a direct ask continuation', async () => {
    const r = await run({ guard: allow().guard, kind: 'cancelled', ...continuation(direct()) });
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]?.recipient).toBe(SENDER);
  });

  it('returns nothing for a cancelled continuation of a room-woken task', async () => {
    const room = { ...direct(), payload: { ...SOURCE, roomId: SENDER_THREAD } };
    const r = await run({ guard: allow().guard, kind: 'cancelled', ...continuation(room) });
    expect(r.messages).toEqual([]);
  });

  it("returns nothing when the continuation's parent is another agent's task", async () => {
    const other = { ...delegated(), owner: B };
    const r = await run({ guard: allow().guard, kind: 'cancelled', ...continuation(other) });
    expect(r.messages).toEqual([]);
  });
});

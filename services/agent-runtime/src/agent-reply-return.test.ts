import { Outcome } from '@magnet/guard-proto';
import {
  AGENT_REPLY_VIA_ROOM_POST,
  AGENT_REPLY_VIA_ROUTINE_DELIVERY,
} from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { deriveRequestId } from './agent-message-recipients.js';
import { returnApprovedAnswer } from './agent-reply-return.js';
import {
  A,
  CORR,
  DM_THREAD,
  ERROR,
  MESSAGE,
  ROOM,
  SENDER,
  SENDER_TASK,
  SENDER_THREAD,
  SOURCE,
  SOURCE_EVENT,
  TASK,
  run,
} from './agent-reply-return-harness.js';
import type { Opts } from './agent-reply-return-harness.js';
import { APPROVAL, B, REPLY, droppedReasons, guardOf } from './room-reply-harness.js';

describe('agent reply return', () => {
  it('returns a direct message reply to its sender, in the sender thread, one hop further', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, source: { hop: 1 } });
    expect(r.messages).toEqual([
      {
        ...{ id: expect.any(String), sender: A, recipient: SENDER, threadId: SENDER_THREAD },
        ...{ correlationId: CORR, inReplyTo: MESSAGE, hop: 2, senderTaskId: TASK },
        ...{ key: deriveRequestId(SOURCE_EVENT, SENDER), text: 'the answer is 42', roomId: null },
      },
    ]);
    expect(r.sent).toEqual([
      expect.objectContaining({ recipientAgentId: SENDER, inReplyTo: MESSAGE, hop: 2 }),
    ]);
    // The return names the answering task's thread: the source message's thread, which woke it.
    expect(r.sent[0]).toMatchObject({ senderThreadId: SOURCE.threadId });
    expect(g.proposals).toHaveLength(1);
    expect(g.proposals[0]).toMatchObject({ destination: `agent:${SENDER}`, taint: [] });
  });

  it.each([AGENT_REPLY_VIA_ROOM_POST, AGENT_REPLY_VIA_ROUTINE_DELIVERY] as const)(
    'never returns a %s reply as the answer, and leaves the task to answer later',
    async (via) => {
      const g = guardOf(Outcome.ALLOW);
      const r = await run({ guard: g.guard, via });
      expect(r.messages).toEqual([]);
      expect(g.proposals).toEqual([]);
      expect(r.events).toEqual([]);
      expect(await returnApprovedAnswer(r.deps as never, r.row)).toBe(false);
    },
  );

  it('falls back to the message thread when the message names no sender thread', async () => {
    const r = await run({ source: { senderThreadId: undefined } });
    expect(r.messages.map((m) => m.threadId)).toEqual([DM_THREAD]);
  });

  it.each<[string, Opts]>([
    ['a reply', {}],
    ['a failure notice', { kind: 'failed' }],
  ])('writes nothing into an archived sender thread for %s', async (_what, opts) => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ ...opts, guard: g.guard, archived: [SENDER_THREAD] });
    expect(r.messages).toEqual([]);
    expect(r.events).toEqual([]);
    // Archived is checked before the Guard is asked: nothing is proposed for a write that is refused.
    expect(g.proposals).toEqual([]);
  });

  it('writes nothing for an approved held return when the sender thread was archived since', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, archived: [SENDER_THREAD], drains: 0 });
    expect(await returnApprovedAnswer(r.deps as never, r.row)).toBe(true);
    expect(r.messages).toEqual([]);
    expect(g.proposals).toEqual([]);
  });

  it('still returns to a sender thread whose state row is not archived (another thread is)', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, archived: [DM_THREAD] });
    expect(r.messages.map((m) => m.threadId)).toEqual([SENDER_THREAD]);
  });

  it('carries the reply taint to the Guard and onto the returned message', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, taint: ['web'] });
    expect(g.proposals[0]).toMatchObject({ taint: ['web'] });
    expect(r.sent[0]).toMatchObject({ taint: ['web'] });
  });

  it('carries the reply origin onto the returned message, and not to the Guard', async () => {
    const origin = [
      { host: 'a.example', firstSeen: '2026-01-01T00:00:00.000Z', via: 'web__fetch' },
    ];
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, taint: ['web'], origin });
    expect(r.sent[0]).toMatchObject({ taint: ['web'], origin });
    expect(JSON.stringify(g.proposals)).not.toContain('a.example');
  });

  it.each<[string, Opts]>([
    ['a room task', { source: { roomId: ROOM, threadId: ROOM } }],
    ['a user task', { source: null }],
    ['a task woken by a reply', { source: { inReplyTo: SENDER_TASK } }],
    ['a task woken by a message to another agent', { source: { recipientAgentId: B } }],
    ['a task that replied explicitly', { answered: true }],
    ['a delegated task', { source: { kind: 'delegation' } }],
  ])('returns nothing for %s', async (_why, opts) => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ ...opts, guard: g.guard });
    expect(r.messages).toEqual([]);
    expect(r.events).toEqual([]);
    expect(g.proposals).toEqual([]);
  });

  it('a Guard BLOCK records guard_denied and writes nothing', async () => {
    const r = await run({ guard: guardOf(Outcome.BLOCK).guard });
    expect(r.messages).toEqual([]);
    expect(droppedReasons(r)).toEqual(['guard_denied']);
    expect(r.events[0]?.payload).toMatchObject({
      ...{ senderAgentId: A, recipientAgentId: SENDER, senderTaskId: TASK },
      ...{ threadId: SENDER_THREAD, correlationId: CORR, messageId: REPLY },
    });
  });

  it('a tainted reply the Guard ASKs about is held on its approval and writes nothing', async () => {
    const r = await run({ guard: guardOf(Outcome.ASK).guard, taint: ['web'] });
    expect(r.messages).toEqual([]);
    expect(droppedReasons(r)).toEqual(['taint_held']);
    expect(r.events[0]?.payload).toMatchObject({ approvalId: APPROVAL });
  });

  it('over the hop limit records hop_limit, asks no Guard and writes nothing', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, source: { hop: 3 } });
    expect(r.messages).toEqual([]);
    expect(g.proposals).toEqual([]);
    expect(droppedReasons(r)).toEqual(['hop_limit']);
    expect(r.events[0]?.payload).toMatchObject({ hop: 4, limit: 3, threadId: SENDER_THREAD });
  });

  it('cuts a reply over the size cap at a character boundary', async () => {
    const r = await run({ text: `a${'é'.repeat(9000)}` });
    const text = r.messages[0]?.text ?? '';
    expect(new TextEncoder().encode(text).length).toBe(16383);
    expect(text).not.toContain('\uFFFD');
  });

  it('a replayed reply writes nothing new and asks no Guard again', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, drains: 2 });
    expect(r.messages).toHaveLength(1);
    expect(r.sent).toHaveLength(1);
    expect(g.proposals).toHaveLength(1);
  });
});

describe('agent reply return: an approved held return', () => {
  it('is written once on approval, to the sender in its thread, in reply to the message', async () => {
    const g = guardOf(Outcome.ASK, Outcome.ALLOW);
    const r = await run({ guard: g.guard, taint: ['web'] });
    expect(droppedReasons(r)).toEqual(['taint_held']);
    expect(await returnApprovedAnswer(r.deps, r.row)).toBe(true);
    // A replayed approval finds the return already written.
    expect(await returnApprovedAnswer(r.deps, r.row)).toBe(true);
    expect(r.messages).toEqual([
      expect.objectContaining({ sender: A, recipient: SENDER, threadId: SENDER_THREAD }),
    ]);
    expect(r.messages[0]).toMatchObject({ inReplyTo: MESSAGE, roomId: null });
    expect(r.events.filter((e) => e.type === 'agent.message')).toHaveLength(1);
    expect(new Set(g.proposals.map((p) => p.requestId))).toEqual(
      new Set([deriveRequestId(SOURCE_EVENT, SENDER)]),
    );
  });

  it('leaves a room reply alone: false, nothing written', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, source: { roomId: ROOM, threadId: ROOM } });
    expect(await returnApprovedAnswer(r.deps, r.row)).toBe(false);
    expect(r.messages).toEqual([]);
    expect(r.events).toEqual([]);
    expect(g.proposals).toEqual([]);
  });
});

describe('agent reply return: failed task', () => {
  it('returns a fixed notice naming the handle, never the error', async () => {
    const r = await run({ kind: 'failed', handle: 'bee' });
    expect(r.messages.map((m) => m.text)).toEqual(['@bee could not answer (the task failed).']);
    expect(r.messages[0]).toMatchObject({ recipient: SENDER, inReplyTo: MESSAGE, hop: 1 });
    expect(JSON.stringify([r.messages, r.events])).not.toContain(ERROR);
  });

  it.each<[string, Opts]>([
    ['the lookup fails', { handle: new Error('registry down') }],
    ['the agent has no handle', {}],
  ])('names the agent id when %s', async (_why, opts) => {
    const r = await run({ ...opts, kind: 'failed' });
    expect(r.messages.map((m) => m.text)).toEqual([`@${A} could not answer (the task failed).`]);
  });

  it('returns nothing for a failed user task', async () => {
    const r = await run({ kind: 'failed', source: null });
    expect(r.messages).toEqual([]);
  });
});

describe('agent reply return: cancelled task (#1428 P5)', () => {
  it('returns a fixed notice with the reason once, in the sender thread, and replays to nothing', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({
      kind: 'cancelled',
      handle: 'bee',
      reason: 'user',
      guard: g.guard,
      drains: 2,
    });
    expect(r.messages.map((m) => m.text)).toEqual([
      '@bee did not answer: its task was cancelled (user).',
    ]);
    expect(r.messages[0]).toMatchObject({
      ...{ recipient: SENDER, inReplyTo: MESSAGE, hop: 1, threadId: SENDER_THREAD },
      key: deriveRequestId(SOURCE_EVENT, SENDER),
    });
    expect(g.proposals).toHaveLength(1);
    expect(g.proposals[0]).toMatchObject({ taint: [] });
  });

  it.each(['user', 'superseded', 'agent_deleted', 'parent_cancelled'])(
    'names the %s reason and nothing else',
    async (reason) => {
      const r = await run({ kind: 'cancelled', handle: 'bee', reason });
      expect(r.messages.map((m) => m.text)).toEqual([
        `@bee did not answer: its task was cancelled (${reason}).`,
      ]);
    },
  );

  it('ignores a cancel event with an unknown reason', async () => {
    const r = await run({ kind: 'cancelled', reason: 'because I said so' });
    expect(r.messages).toEqual([]);
  });

  it('returns nothing for a cancelled user task', async () => {
    const r = await run({ kind: 'cancelled', source: null });
    expect(r.messages).toEqual([]);
  });

  it('returns nothing for a cancelled delegated child: delegate_task reports that one', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ kind: 'cancelled', source: { kind: 'delegation' }, guard: g.guard });
    expect(r.messages).toEqual([]);
    expect(g.proposals).toEqual([]);
  });

  it('returns nothing when the task already answered the message', async () => {
    const r = await run({ kind: 'cancelled', answered: true });
    expect(r.messages).toEqual([]);
  });

  it("ignores another tenant's cancel event", async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ kind: 'cancelled', cancelUser: `Z`, guard: g.guard });
    expect(r.messages).toEqual([]);
    expect(g.proposals).toEqual([]);
  });

  it('records a Guard hold as dropped and writes nothing', async () => {
    const g = guardOf(Outcome.DENY);
    const r = await run({ kind: 'cancelled', guard: g.guard });
    expect(r.messages).toEqual([]);
    expect(droppedReasons(r)).toEqual(['guard_denied']);
  });

  it('writes nothing into an archived sender thread', async () => {
    const r = await run({ kind: 'cancelled', archived: [SENDER_THREAD] });
    expect(r.messages).toEqual([]);
  });
});

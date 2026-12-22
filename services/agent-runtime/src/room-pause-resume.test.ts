import { Code, ConnectError } from '@connectrpc/connect';
import { Outcome } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { deriveRequestId } from './agent-message-recipients.js';
import { createHeldWakeApprovalSubscriber } from './held-wake-approval-subscriber.js';
import { handlePauseResumed } from './room-pause-resume.js';
import {
  A,
  APPROVAL,
  B,
  C,
  PAUSE,
  REPLY,
  RESUME,
  RESUME_ROW,
  ROOM,
  SENDER,
  TASK,
  USER_RESUME_ROW,
  decided,
  fakeDeps,
  guardOf,
  route,
} from './room-pause-resume-harness.js';
import type { FakeOpts, Hold, Row } from './room-pause-resume-harness.js';

describe('resuming a room pause', () => {
  it('wakes exactly the resumed agents, never the skipped ones', async () => {
    const r = await route([RESUME_ROW], { members: [SENDER, A, B, C], held: [A, B, C] });
    expect([...r.tasks.keys()].sort()).toEqual([`${RESUME}:${A}`, `${RESUME}:${B}`]);
    expect(r.start).toHaveBeenCalledTimes(2);
  });

  it('starts a new chain at hop 0 under the resume event id, still requested by the sender', async () => {
    const r = await route([RESUME_ROW], { taint: ['web'] });
    for (const agentId of [A, B]) {
      expect(r.tasks.get(`${RESUME}:${agentId}`)).toEqual({
        ...{ agentId, hop: 0, correlationId: RESUME },
        requestedBy: `agent:${SENDER}`,
      });
    }
    expect(r.proposals.map((p) => p.requestId).sort()).toEqual(
      [deriveRequestId(RESUME, A), deriveRequestId(RESUME, B)].sort(),
    );
    expect(r.proposals[0]).toMatchObject({ taskId: TASK, agentId: SENDER, taint: ['web'] });
    expect(r.inputs()[0]).toMatchObject({ sourceEventId: RESUME, taint: ['web'] });
    expect(r.inputs()[0]?.userText).toContain('<untrusted_agent_message');
  });

  it('records the original reply id if a resumed wake hits wake_limit so it stays resumable', async () => {
    const r = await route([RESUME_ROW], { wakeCount: 100 });
    expect(r.tasks.size).toBe(0);
    expect(r.notes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: 'wake_limit',
          messageId: REPLY,
          correlationId: RESUME,
          recipientAgentId: A,
        }),
      ]),
    );
  });

  it('a replayed event does not wake twice and asks the Guard once per agent', async () => {
    const r = await route([RESUME_ROW, RESUME_ROW], {}, 2);
    expect(r.tasks.size).toBe(2);
    expect(r.proposals).toHaveLength(2);
  });

  it('a resume read again by a later drain does not wake an agent it refused', async () => {
    const opts: FakeOpts = { members: [SENDER, B] };
    const f = fakeDeps([RESUME_ROW], opts);
    const sub = createHeldWakeApprovalSubscriber(f.deps);
    await sub.drain();
    opts.members = [SENDER, A, B];
    await sub.drain();
    expect([...f.tasks.keys()]).toEqual([`${RESUME}:${B}`]);
    await sub.stop();
  });

  it.each([
    ['the member was removed between click and wake', { members: [SENDER, B] }, 'not_member'],
    ['the room was archived', { archived: true }, 'room_archived'],
    ['the mentioning reply is not found', { held: [B] }, 'reply_not_found'],
  ] as const)('skips and logs A when %s', async (_why, opts, check) => {
    const f = fakeDeps([], opts);
    await handlePauseResumed(f.deps, RESUME_ROW);
    expect(f.tasks.has(`${RESUME}:${A}`)).toBe(false);
    expect(f.proposals.map((p) => p.destination)).not.toContain(`agent:${A}`);
    expect(f.warn).toHaveBeenCalledWith(
      { event: 'room.pause_resume_skipped', eventId: RESUME, recipientAgentId: A, check },
      'resumed agent not woken',
    );
  });
});

describe('resuming a room pause: the archive at the task insert (#1214 L1)', () => {
  it('wakes nobody when the room reads live for the resume and archived on the insert', async () => {
    const r = await route([RESUME_ROW], { archivedAtInsert: true });
    expect(r.tasks.size).toBe(0);
    expect(r.start).not.toHaveBeenCalled();
  });
});

describe('resuming a room pause: the Policy Guard', () => {
  it('holds a tainted reply on ASK, and its approval then wakes the agent once', async () => {
    const events: Row[] = [];
    const f = fakeDeps(events, {
      taint: ['web'],
      guard: guardOf(Outcome.ASK, Outcome.ASK, Outcome.ALLOW),
    });
    await handlePauseResumed(f.deps, RESUME_ROW);
    expect(f.tasks.size).toBe(0);
    const held = f.notes.map((n) => [n['reason'], n['recipientAgentId'], n['messageId']]);
    expect(held).toEqual(
      expect.arrayContaining([
        ['taint_held', A, RESUME],
        ['taint_held', B, RESUME],
      ]),
    );
    expect(f.notes[0]).toMatchObject({ approvalId: APPROVAL, correlationId: RESUME, hop: 0 });
    f.notes.splice(0, f.notes.length, ...f.notes.filter((n) => n['recipientAgentId'] === A));
    events.push(decided(true));
    await createHeldWakeApprovalSubscriber(f.deps).drain();
    expect([...f.tasks.keys()]).toEqual([`${RESUME}:${A}`]);
    expect(f.proposals.at(-1)).toMatchObject({
      requestId: deriveRequestId(RESUME, A),
      taint: ['web'],
    });
    expect(f.inputs()).toEqual([expect.objectContaining({ ownerAgentId: A, taint: ['web'] })]);
  });

  it('a permanent Guard failure wakes nobody and does not throw', async () => {
    const guard = guardOf(new ConnectError('bad', Code.InvalidArgument));
    const r = await route([RESUME_ROW], { guard });
    expect(r.tasks.size).toBe(0);
    expect(r.start).not.toHaveBeenCalled();
    expect(r.notes.map((n) => n['reason'])).toEqual(['guard_denied', 'guard_denied']);
  });
});

describe('a room the user paused', () => {
  const held = (agentId: string): Hold => ({
    ...{ roomId: ROOM, pauseId: PAUSE, sourceEventId: RESUME, agentId },
  });

  it('holds a chain Continue before the Guard, and its resume replays it once, at hop 0 with the same request ids', async () => {
    const f = fakeDeps([], { taint: ['web'] });
    f.pause.active = true;
    await handlePauseResumed(f.deps, RESUME_ROW);
    expect(f.tasks.size).toBe(0);
    expect(f.pause.holds).toEqual([held(A), held(B)]);
    expect(f.proposals).toHaveLength(0);
    f.pause.active = false;
    await handlePauseResumed(f.deps, USER_RESUME_ROW);
    await handlePauseResumed(f.deps, USER_RESUME_ROW);
    expect([...f.tasks.keys()].sort()).toEqual([`${RESUME}:${A}`, `${RESUME}:${B}`]);
    expect(f.tasks.get(`${RESUME}:${A}`)).toMatchObject({ hop: 0, correlationId: RESUME });
    expect(new Set(f.inputs().map((i) => i.ownerAgentId))).toEqual(new Set([A, B]));
    expect(f.inputs().every((i) => i.taint?.join() === 'web')).toBe(true);
    const ids = new Set(f.proposals.map((p) => p.requestId));
    expect(ids).toEqual(new Set([deriveRequestId(RESUME, A), deriveRequestId(RESUME, B)]));
  });

  it('a resume of a pause that held nothing wakes nobody and is not read as a loop-guard pause', async () => {
    const f = fakeDeps([]);
    await handlePauseResumed(f.deps, USER_RESUME_ROW);
    expect(f.tasks.size).toBe(0);
    expect(f.proposals).toHaveLength(0);
    expect(f.warn).not.toHaveBeenCalled();
  });

  it('holds an approved wake while the room is paused', async () => {
    const events: Row[] = [];
    const f = fakeDeps(events, {
      taint: ['web'],
      guard: guardOf(Outcome.ASK, Outcome.ASK, Outcome.ALLOW),
    });
    await handlePauseResumed(f.deps, RESUME_ROW);
    f.notes.splice(0, f.notes.length, ...f.notes.filter((n) => n['recipientAgentId'] === A));
    f.pause.active = true;
    events.push(decided(true));
    const asked = f.proposals.length;
    await createHeldWakeApprovalSubscriber(f.deps).drain();
    expect(f.tasks.size).toBe(0);
    expect(f.pause.holds).toEqual([held(A)]);
    expect(f.proposals).toHaveLength(asked);
  });

  it('gives up on a replay the Guard keeps failing with an alert per agent, never silently', async () => {
    const unavailable = new ConnectError('down', Code.Unavailable);
    const guard = guardOf(unavailable);
    const f = fakeDeps([USER_RESUME_ROW], { guard });
    f.pause.active = true;
    await handlePauseResumed(f.deps, RESUME_ROW);
    f.pause.active = false;
    const retry = {
      wakeRetry: { maxAttempts: 1, maxAgeMs: 3_600_000 },
      alerts: { record: vi.fn() },
    };
    const sub = createHeldWakeApprovalSubscriber({ ...f.deps, ...retry });
    await sub.drain();
    expect(f.tasks.size).toBe(0);
    const given = retry.alerts.record.mock.calls
      .map((c) => c[1] as Record<string, unknown>)
      .filter((a) => a['subscriber'] === 'room-pause-replay')
      .map((a) => [a['code'], a['agentId'], a['eventId'], a['threadId']]);
    expect(given.sort()).toEqual([
      ['Unavailable', A, RESUME, ROOM],
      ['Unavailable', B, RESUME, ROOM],
    ]);
    expect(f.pause.replayed.map((h) => h.agentId).sort()).toEqual([A, B]);
    await sub.stop();
  });
});

import { Code, ConnectError } from '@connectrpc/connect';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GuardClient, MessageProposal } from './agent-message-guard.js';
import { deriveRequestId } from './agent-message-recipients.js';
import { EVENT_ABANDONED_ALERT } from './guard-error.js';
import { createHeldWakeApprovalSubscriber } from './held-wake-approval-subscriber.js';
import { handlePauseResumed } from './room-pause-resume.js';
import {
  A,
  B,
  PAUSE,
  RESUME,
  RESUME_2,
  RESUME_ROW,
  ROOM,
  SENDER,
  USER_RESUME_ROW,
  fakeDeps,
  heldBy,
} from './room-pause-resume-harness.js';
import type { FakeOpts } from './room-pause-resume-harness.js';

const LATER = '01ARZ3NDEKTSV4RRFFQ69G5FC4';
const GONE = '01ARZ3NDEKTSV4RRFFQ69G5FC5';

/** A later loop-guard resume in the subscriber's batch, after the user pause's resume. */
const LATER_ROW = { ...RESUME_ROW, id: LATER };

/**
 * The user's pause held the chain Continue RESUME (A and B); its resume and LATER are then read
 * by the held-wake subscriber, with the registry answering A's version as `versionOfA`.
 */
async function pausedThenResumed(versionOfA: () => Promise<string>, opts: FakeOpts = {}) {
  const f = fakeDeps([USER_RESUME_ROW, LATER_ROW], opts);
  f.pause.active = true;
  await handlePauseResumed(f.deps, RESUME_ROW);
  f.pause.active = false;
  f.deps.agents.getAgent.mockImplementation(async (r: { agentId: string }) => {
    const definitionVersion = r.agentId === A ? await versionOfA() : '4';
    return { id: r.agentId, definitionVersion };
  });
  const alerts = { record: vi.fn() };
  const sub = createHeldWakeApprovalSubscriber({ ...f.deps, alerts });
  return { ...f, alerts, sub };
}

const abandoned = (eventId: string, code: string, threadId?: string) =>
  expect.objectContaining({
    ...{ subscriber: 'room-pause-replay', code, eventId, agentId: A },
    ...(threadId === undefined ? {} : { threadId }),
  });

describe('replaying a user pause: a wake that can never run', () => {
  it('skips an agent with no active version with an alert in the room, and goes on', async () => {
    const f = await pausedThenResumed(() => Promise.resolve(''));
    await f.sub.drain();
    await f.sub.drain();
    // B is woken once by the replay and once by LATER; A by neither, and nothing is stuck.
    expect([...f.tasks.keys()].sort()).toEqual([`${RESUME}:${B}`, `${LATER}:${B}`]);
    expect(f.alerts.record).toHaveBeenCalledWith(
      EVENT_ABANDONED_ALERT,
      abandoned(RESUME, 'missing_active_version', ROOM),
    );
    expect(f.alerts.record).toHaveBeenCalledWith(
      EVENT_ABANDONED_ALERT,
      abandoned(LATER, 'missing_active_version'),
    );
    await f.sub.stop();
  });

  it('skips (logged) an agent removed from the room meanwhile, and goes on', async () => {
    const f = await pausedThenResumed(() => Promise.resolve('4'), { members: [SENDER, B] });
    await f.sub.drain();
    expect([...f.tasks.keys()].sort()).toEqual([`${RESUME}:${B}`, `${LATER}:${B}`]);
    expect(f.warn).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: RESUME, recipientAgentId: A, check: 'not_member' }),
      'resumed agent not woken',
    );
    await f.sub.stop();
  });

  it('alerts a held wake whose source event is gone and still replays the others', async () => {
    const f = await pausedThenResumed(() => Promise.resolve('4'));
    f.pause.holds.push({ roomId: ROOM, pauseId: PAUSE, sourceEventId: GONE, agentId: A });
    await f.sub.drain();
    expect(f.tasks.has(`${RESUME}:${A}`)).toBe(true);
    expect(f.alerts.record).toHaveBeenCalledWith(
      EVENT_ABANDONED_ALERT,
      abandoned(GONE, 'source_missing', ROOM),
    );
    await f.sub.stop();
  });

  it('retries a transient registry failure: nothing is skipped, and the retry wakes the agent', async () => {
    let calls = 0;
    const flaky = () => {
      calls += 1;
      return calls === 1
        ? Promise.reject(new ConnectError('down', Code.Unavailable))
        : Promise.resolve('4');
    };
    const f = await pausedThenResumed(flaky);
    await f.sub.drain();
    expect(f.tasks.has(`${RESUME}:${A}`)).toBe(false);
    // The resume failed: LATER, behind it, waits for the retry.
    expect(f.tasks.has(`${LATER}:${B}`)).toBe(false);
    await f.sub.drain();
    expect([...f.tasks.keys()].filter((k) => k.endsWith(A)).sort()).toEqual([
      `${RESUME}:${A}`,
      `${LATER}:${A}`,
    ]);
    expect(f.alerts.record).not.toHaveBeenCalled();
    await f.sub.stop();
  });
});

describe('replaying a user pause: each held wake once', () => {
  it('wakes only the agents the pause held, not one the source would wake now', async () => {
    const f = fakeDeps([USER_RESUME_ROW]);
    // RESUME names A and B, but only A's wake was held.
    f.pause.holds.push(heldBy(RESUME, A));
    const sub = createHeldWakeApprovalSubscriber(f.deps);
    await sub.drain();
    expect([...f.tasks.keys()]).toEqual([`${RESUME}:${A}`]);
    expect(f.proposals.map((p) => p.destination)).toEqual([`agent:${A}`]);
    await sub.stop();
  });

  it('never replays a finished resume again, also after a restart: a refused wake stays refused', async () => {
    const opts: FakeOpts = { members: [SENDER, B] };
    const f = fakeDeps([USER_RESUME_ROW], opts);
    f.pause.holds.push(heldBy(RESUME, A), heldBy(RESUME, B));
    await createHeldWakeApprovalSubscriber(f.deps).drain();
    expect([...f.tasks.keys()]).toEqual([`${RESUME}:${B}`]);
    // A joins again; a new process (nothing kept in memory) reads the resume again, twice.
    opts.members = [SENDER, A, B];
    const restarted = createHeldWakeApprovalSubscriber(f.deps);
    await restarted.drain();
    await restarted.drain();
    expect([...f.tasks.keys()]).toEqual([`${RESUME}:${B}`]);
    expect(f.proposals).toHaveLength(1);
    expect(f.pause.replayed.map((h) => h.agentId).sort()).toEqual([A, B].sort());
    expect(f.pause.holds).toHaveLength(2);
    await restarted.stop();
  });
});

describe('replaying a user pause: a Guard that keeps failing', () => {
  const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '', result: new Uint8Array() };
  const down = new ConnectError('down', Code.Unavailable);
  // The backoff retry a failed drain schedules never fires: each drain here is explicit.
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  /** RESUME and RESUME_2 held for A and B; the Guard fails every proposal of `failing` sources. */
  function stuckOn(failing: string[]) {
    const bad = new Set(failing.flatMap((s) => [A, B].map((id) => deriveRequestId(s, id))));
    const proposals: MessageProposal[] = [];
    const guard: GuardClient = {
      proposeAction: (p) => {
        proposals.push(p);
        return bad.has(p.requestId)
          ? Promise.reject(down)
          : Promise.resolve(ALLOW as ActionOutcome);
      },
    };
    const f = fakeDeps([USER_RESUME_ROW], { guard: { guard, proposals } });
    f.pause.holds.push(...[RESUME, RESUME_2].flatMap((s) => [heldBy(s, A), heldBy(s, B)]));
    const alerts = { record: vi.fn() };
    const wakeRetry = { maxAttempts: 2, maxAgeMs: 3_600_000 };
    const sub = createHeldWakeApprovalSubscriber({ ...f.deps, alerts, wakeRetry });
    const given = (eventId: string) =>
      [A, B].map((agentId) =>
        expect.objectContaining({ subscriber: 'room-pause-replay', eventId, agentId }),
      );
    const replayAlerts = () =>
      alerts.record.mock.calls
        .map((c) => c[1] as Record<string, unknown>)
        .filter((a) => a['subscriber'] === 'room-pause-replay');
    return { ...f, sub, given, replayAlerts };
  }

  it('gives up on that source only, alerted per agent even when a note exists, and replays the rest', async () => {
    const f = stuckOn([RESUME]);
    // An older note for A on RESUME, which a guard_unavailable note would be deduplicated against.
    f.notes.push({ reason: 'taint_held', messageId: RESUME, recipientAgentId: A });
    await f.sub.drain();
    await f.sub.drain();
    expect([...f.tasks.keys()].sort()).toEqual([`${RESUME_2}:${A}`, `${RESUME_2}:${B}`]);
    expect(f.replayAlerts()).toEqual(f.given(RESUME));
    expect(f.replayAlerts()[0]).toMatchObject({ code: 'Unavailable', threadId: ROOM });
    await f.sub.stop();
  });

  it('gives the next source its own full round of retries', async () => {
    const f = stuckOn([RESUME, RESUME_2]);
    for (let i = 0; i < 3; i += 1) await f.sub.drain();
    expect(f.replayAlerts()).toEqual(f.given(RESUME));
    await f.sub.drain();
    expect(f.replayAlerts()).toEqual([...f.given(RESUME), ...f.given(RESUME_2)]);
    expect(f.tasks.size).toBe(0);
    await f.sub.stop();
  });
});

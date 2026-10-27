import { Code, ConnectError } from '@connectrpc/connect';
import { Outcome } from '@magnet/guard-proto';
import { describe, expect, it } from 'vitest';
import {
  A,
  APPROVAL,
  B,
  NEXT_REPLY,
  REPLY,
  USER,
  droppedReasons,
  guardByDestination,
  guardOf,
  routeWithRetryHeld,
} from './room-reply-harness.js';
import type { Dropped } from './room-reply-harness.js';

describe('room reply mentions: capped Guard retries', () => {
  const down = () => new ConnectError('down', Code.Unavailable);
  const cap = (maxAttempts: number, maxAgeMs = 3_600_000) => ({ maxAttempts, maxAgeMs });

  it('drops the wake as guard_unavailable once the attempt cap is reached, and moves the cursor on', async () => {
    const g = guardOf(down(), down(), down(), Outcome.ALLOW);
    const r = await routeWithRetryHeld('hi @a', {
      ...{ taint: ['web'], guard: g.guard, wakeRetry: cap(3), drains: 3, next: 'now @b' },
    });
    expect(g.proposals.map((p) => p.destination).at(-1)).toBe(`agent:${B}`);
    expect(droppedReasons(r)).toEqual(['guard_unavailable']);
    expect(r.events[0]?.payload).toMatchObject({ recipientAgentId: A });
    expect(r.tasks.map((t) => t.agentId)).toEqual([B]);
    expect(r.cursor).toEqual([REPLY, NEXT_REPLY]);
    expect(r.alerts.map((a) => a.event)).toEqual(['agent_wake.event_abandoned']);
    expect(r.alerts[0]?.fields).toMatchObject({
      ...{ eventId: REPLY, attempts: 3, code: 'Unavailable', userId: USER },
    });
  });

  it('keeps retrying below the cap: nothing recorded, no alert, cursor held', async () => {
    const g = guardOf(down());
    const r = await routeWithRetryHeld('hi @a', {
      ...{ taint: ['web'], guard: g.guard, wakeRetry: cap(3), drains: 2 },
    });
    expect(droppedReasons(r)).toEqual([]);
    expect(r.alerts).toEqual([]);
    expect(r.cursor).toEqual([]);
  });

  it('drops the wake once the event has been failing for the age cap', async () => {
    let clock = 0;
    const r = await routeWithRetryHeld('hi @a', {
      ...{ taint: ['web'], guard: guardOf(down()).guard, wakeRetry: cap(100, 5_000), drains: 2 },
      now: () => (clock += 6_000),
    });
    expect(droppedReasons(r)).toEqual(['guard_unavailable']);
    expect(r.cursor).toEqual([REPLY]);
  });

  it('keeps the event pending when the drop cannot be recorded', async () => {
    const opts = { guard: guardOf(down()).guard, wakeRetry: cap(1), recordFails: true };
    const r = await routeWithRetryHeld('hi @a', { ...opts, taint: ['web'] });
    expect(r.cursor).toEqual([]);
    expect(r.alerts).toEqual([]);
  });

  it('alerts on every Unauthenticated Guard failure, never with message text', async () => {
    const auth = new ConnectError('no', Code.Unauthenticated);
    const r = await routeWithRetryHeld('secret @a', {
      ...{ taint: ['web'], guard: guardOf(auth).guard, wakeRetry: cap(10), drains: 2 },
    });
    const unauth = r.alerts.filter((a) => a.event === 'agent_wake.guard_unauthenticated');
    expect(unauth.map((a) => a.fields['code'])).toEqual(['Unauthenticated', 'Unauthenticated']);
    expect(JSON.stringify(r.alerts)).not.toContain('secret');
  });

  it('recovers when the Guard comes back below the cap: member woken, nothing dropped or alerted', async () => {
    const g = guardOf(down(), down(), Outcome.ALLOW);
    const r = await routeWithRetryHeld('hi @a', {
      ...{ taint: ['web'], guard: g.guard, wakeRetry: cap(3), drains: 3 },
    });
    expect(g.proposals).toHaveLength(3);
    expect(r.tasks.map((t) => t.agentId)).toEqual([A]);
    expect(r.start).toHaveBeenCalledTimes(1);
    expect(droppedReasons(r)).toEqual([]);
    expect(r.alerts).toEqual([]);
    expect(r.cursor).toEqual([REPLY]);
  });

  it('counts attempts per event, and a handled event starts over if it is replayed and fails again', async () => {
    // Failures total 4 (> the cap of 3), yet no single event reaches 3 in a row. Pass 4 replays the
    // handled reply (the lookback window), which fails once more: only the reset after its success
    // keeps that at attempt 1.
    const g = guardByDestination({
      [`agent:${A}`]: [down(), down(), Outcome.ALLOW, down(), Outcome.ALLOW],
      [`agent:${B}`]: [down(), Outcome.ALLOW],
    });
    const r = await routeWithRetryHeld('hi @a', {
      ...{ taint: ['web'], guard: g.guard, wakeRetry: cap(3), drains: 5, next: 'now @b' },
    });
    expect(new Set(r.tasks.map((t) => t.agentId))).toEqual(new Set([A, B]));
    expect(droppedReasons(r)).toEqual([]);
    expect(r.alerts).toEqual([]);
    expect([...new Set(r.cursor)]).toEqual([REPLY, NEXT_REPLY]);
  });

  it.each([
    ['the room lookup fails', { roomFails: true }],
    ['the handle lookup fails', { resolveFails: true }],
  ])(
    'never abandons on a non-Guard error (%s): no note, no alert, cursor held',
    async (_why, fault) => {
      const g = guardOf(down());
      const r = await routeWithRetryHeld('hi @a', {
        ...{ taint: ['web'], guard: g.guard, wakeRetry: cap(1), drains: 3 },
        ...fault,
      });
      expect(g.proposals).toEqual([]);
      expect(r.start).not.toHaveBeenCalled();
      expect(droppedReasons(r)).toEqual([]);
      expect(r.alerts).toEqual([]);
      expect(r.cursor).toEqual([]);
    },
  );

  describe('a reply mentioning two members, one of whose Guard calls keeps failing', () => {
    const droppedOf = (r: Dropped) =>
      r.events
        .filter((e) => e.type === 'agent.message.dropped')
        .map((e) => [e.payload['reason'], e.payload['recipientAgentId']]);

    it('notes only the pending member: an already woken one keeps its task and gets no note', async () => {
      const g = guardByDestination({ [`agent:${B}`]: [down()] });
      const r = await routeWithRetryHeld('hi @a and @b', {
        ...{ taint: ['web'], guard: g.guard, wakeRetry: cap(2), drains: 2, woken: [A] },
      });
      expect(droppedOf(r)).toEqual([['guard_unavailable', B]]);
      expect(g.proposals.map((p) => p.destination)).not.toContain(`agent:${A}`);
      expect(r.inputs.map((i) => i.ownerAgentId)).toEqual(expect.arrayContaining([A]));
      expect(r.inputs.map((i) => i.ownerAgentId)).not.toContain(B);
      expect(r.alerts.map((a) => a.event)).toEqual(['agent_wake.event_abandoned']);
      expect(r.cursor).toEqual([REPLY]);
    });

    it('notes only the pending member: a taint-held one keeps its taint_held note alone', async () => {
      const g = guardByDestination({
        [`agent:${A}`]: [Outcome.ASK],
        [`agent:${B}`]: [down()],
      });
      const r = await routeWithRetryHeld('hi @a and @b', {
        ...{ taint: ['web'], guard: g.guard, wakeRetry: cap(2), drains: 2 },
      });
      expect(droppedOf(r)).toEqual([
        ['taint_held', A],
        ['guard_unavailable', B],
      ]);
      const held = r.events.find((e) => e.payload['recipientAgentId'] === A);
      expect(held?.payload).toMatchObject({ approvalId: APPROVAL });
      expect(r.tasks).toEqual([]);
      expect(r.alerts.map((a) => a.event)).toEqual(['agent_wake.event_abandoned']);
      expect(r.cursor).toEqual([REPLY]);
    });
  });
});

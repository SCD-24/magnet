import { Outcome } from '@magnet/guard-proto';
import { DEFAULT_AGENT_MESSAGE_LIMITS } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { A, droppedReasons, guardOf, route } from './room-reply-harness.js';

describe('room reply mentions: tainted chain when the Guard lifts the hold (ALLOW)', () => {
  const tainted = (extra: object = {}) => ({
    ...{ taint: ['web'], guard: guardOf(Outcome.ALLOW).guard },
    ...extra,
  });
  // A 4-agent room: the room hop limit is 4 (see "room hop limit" above).
  const roomHops = 4;
  const { maxWakesPerCorrelation: cap } = DEFAULT_AGENT_MESSAGE_LIMITS;

  it('a tainted room chain stops at the hop limit: the last hop wakes with its taint, the next pauses', async () => {
    const last = await route('hi @a', tainted({ parentHop: roomHops - 1 }));
    expect(last.tasks.map((t) => t.hop)).toEqual([roomHops]);
    expect(last.inputs[0]).toMatchObject({ ownerAgentId: A, taint: ['web'] });
    const g = guardOf(Outcome.ALLOW);
    const over = await route('hi @a', { taint: ['web'], guard: g.guard, parentHop: roomHops });
    expect(over.tasks).toEqual([]);
    expect(over.start).not.toHaveBeenCalled();
    expect(droppedReasons(over)).toEqual(['hop_limit']);
    expect(g.proposals).toEqual([]);
  });

  it('a tainted room chain stops at the wake cap: the last slot wakes, the next pauses', async () => {
    const last = await route('hi @a', tainted({ corrTasks: cap - 1 }));
    expect(last.tasks).toHaveLength(1);
    expect(last.inputs[0]).toMatchObject({ ownerAgentId: A, taint: ['web'] });
    const over = await route('hi @a', tainted({ corrTasks: cap }));
    expect(over.tasks).toEqual([]);
    expect(over.start).not.toHaveBeenCalled();
    expect(droppedReasons(over)).toEqual(['wake_limit']);
    expect(over.events[0]?.payload).toMatchObject({ limit: cap });
  });
});

import type { Agent, ThreadItem } from '../api';
import { DROP_NOTE_TEXT, agentPendings, chatReducer, initialChatState } from './chatState';
import { droppedEvent } from './droppedFixtures';
import { SOURCE_MISSING_TEXT } from './abandonedWake';
import { USER_PAUSE_TEXT, isContinuablePause } from './droppedNotes';
import { noteBody } from './noteBody';

const THREAD = 'th';

function apply(event: ThreadItem) {
  return chatReducer(initialChatState, { type: 'event', event, threadId: THREAD });
}

/** The pause note a dropped event of `reason` carrying `limit` shows in the room. */
function noteWith(reason: string, limit: unknown): string | undefined {
  const event = droppedEvent(reason, `N-${reason}-${String(limit)}`);
  event.payload = { ...event.payload, limit, threadId: THREAD };
  return apply(event).turns[0]?.text;
}

describe('pause notes for the loop guards', () => {
  const paused = (n: number, reason: 'hop_limit' | 'wake_limit' = 'hop_limit') =>
    `Paused after ${String(n)} ${reason === 'wake_limit' ? 'agent turns' : 'agent-to-agent replies'} so they don't loop. Reply to continue.`;

  it('words the defaults with the limit and what to do next', () => {
    expect(DROP_NOTE_TEXT.hop_limit).toBe(paused(3));
    expect(DROP_NOTE_TEXT.wake_limit).toBe(paused(10, 'wake_limit'));
  });

  it('names the limit the event carries', () => {
    expect(noteWith('hop_limit', 5)).toBe(paused(5));
    expect(noteWith('wake_limit', 4)).toBe(paused(4, 'wake_limit'));
  });

  it('carries the limit it names on the turn', () => {
    const event = droppedEvent('hop_limit', 'N-turn');
    event.payload = { ...event.payload, limit: 5, threadId: THREAD };
    expect(apply(event).turns[0]?.limit).toBe(5);
  });

  it('falls back to the default when the limit is missing or not a positive number', () => {
    expect(noteWith('hop_limit', undefined)).toBe(DROP_NOTE_TEXT.hop_limit);
    expect(noteWith('wake_limit', 'x')).toBe(DROP_NOTE_TEXT.wake_limit);
    expect(noteWith('hop_limit', -1)).toBe(DROP_NOTE_TEXT.hop_limit);
  });

  it('never says after 0: a limit of 0 falls back to the default', () => {
    expect(noteWith('hop_limit', 0)).toBe(paused(3));
    expect(noteWith('wake_limit', 0)).toBe(paused(10, 'wake_limit'));
  });
});

describe('one pause per correlation and reason', () => {
  const created = (taskId: string, agent: string, correlationId?: string): ThreadItem => ({
    id: `C-${taskId}`,
    type: 'task.created',
    payload: { taskId, threadId: THREAD, ownerAgentId: agent, correlationId },
  });
  const dropped = (id: string, extra: Record<string, unknown>): ThreadItem => {
    const event = droppedEvent('hop_limit', id);
    event.payload = { ...event.payload, threadId: THREAD, correlationId: 'K1', ...extra };
    return event;
  };
  const run = (events: ThreadItem[], from = initialChatState) =>
    events.reduce(
      (state, event) => chatReducer(state, { type: 'event', event, threadId: THREAD }),
      from,
    );

  it('collapses several dropped events of one correlation and reason into one note', () => {
    const state = run([
      dropped('D1', { recipientAgentId: 'A' }),
      dropped('D2', { recipientAgentId: 'B' }),
      dropped('D3', { recipientAgentId: 'B' }),
    ]);
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0].droppedAgentIds).toEqual(['A', 'B']);
  });

  it('keeps a note per correlation and per reason', () => {
    const wake = dropped('D3', { reason: 'wake_limit' });
    const other = dropped('D2', { correlationId: 'K2' });
    expect(run([dropped('D1', {}), other, wake]).turns).toHaveLength(3);
  });

  it('rebuilds the same single note when history replays the events', () => {
    const events = [dropped('D1', {}), dropped('D2', {})];
    const live = run(events);
    const reloaded = run(events, initialChatState);
    expect(reloaded.turns).toEqual(live.turns);
    expect(reloaded.turns).toHaveLength(1);
  });

  it("never settles a held agent's still-running earlier task", () => {
    const opened = run([created('T-A', 'A', 'K1')]);
    const drops = [
      dropped('D1', { recipientAgentId: 'A', heldAgentIds: ['A'] }),
      dropped('D2', { recipientAgentId: 'A', heldAgentIds: ['A'], correlationId: undefined }),
    ];
    for (const drop of drops) {
      const state = run([drop], opened);
      expect(state.pending).toEqual(['T-A']);
      expect(state.working).toBe(true);
      expect(state.taskPhase).toEqual(opened.taskPhase);
      expect(state.taskActivity).toEqual(opened.taskActivity);
      expect(state.closed).not.toHaveProperty('T-A');
      expect(state.turns.map((t) => t.role)).toEqual(['note']);
    }
  });

  it("a real timeout of a held agent's task after the pause still shows No response", () => {
    const opened = run([created('T-A', 'A', 'K1')]);
    const held = run([dropped('D1', { recipientAgentId: 'A', heldAgentIds: ['A'] })], opened);
    const timed = chatReducer(held, { type: 'taskPhase', taskId: 'T-A', phase: 'stalled' });
    expect(timed.pending).toEqual(['T-A']);
    expect(timed.taskPhase['T-A']).toBe('stalled');
  });

  it('merges pause rows of different messages into one note naming everyone held', () => {
    const first = dropped('D1', { recipientAgentId: 'A', heldAgentIds: ['A'], messageId: 'M1' });
    const second = dropped('D2', {
      ...{ recipientAgentId: 'B', heldAgentIds: ['B', 'C'], messageId: 'M2' },
    });
    for (const events of [
      [first, second],
      [second, first],
    ]) {
      const state = run(events);
      expect(state.turns).toHaveLength(1);
      expect([...(state.turns[0].droppedAgentIds ?? [])].sort()).toEqual(['A', 'B', 'C']);
    }
    expect(run([first, second]).turns[0].droppedAgentIds).toEqual(['A', 'B', 'C']);
  });

  it('shows one wake_limit note naming every agent of a reply that held several', () => {
    const held = dropped('D1', {
      ...{ reason: 'wake_limit', recipientAgentId: 'B', heldAgentIds: ['B', 'C'], limit: 10 },
    });
    const state = run([held, held]);
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0].droppedAgentIds).toEqual(['B', 'C']);
    const agents = [
      { id: 'B', handle: 'bee' },
      { id: 'C', handle: 'sea' },
    ] as Agent[];
    expect(noteBody(state.turns[0], agents)).toBe(
      "Paused after 10 agent turns so they don't loop. @bee and @sea are waiting. Reply to continue.",
    );
  });

  it('merges per-recipient wake_limit rows of one reply into one note naming all of them', () => {
    const rowFor = (id: string, agent: string) =>
      dropped(id, {
        reason: 'wake_limit',
        recipientAgentId: agent,
        heldAgentIds: [agent],
        limit: 10,
        messageId: 'M1',
      });
    const d1 = rowFor('D1', 'B');
    const d2 = rowFor('D2', 'C');
    const agents = [
      { id: 'B', handle: 'bee' },
      { id: 'C', handle: 'sea' },
    ] as Agent[];
    // Names follow arrival order; the wording is the approved one either way.
    const cases: [ThreadItem[], string][] = [
      [[d1, d2], '@bee and @sea'],
      [[d2, d1], '@sea and @bee'],
      [[d1, d2, d1, d2], '@bee and @sea'],
    ];
    for (const [events, names] of cases) {
      const state = run(events);
      expect(state.turns).toHaveLength(1);
      expect([...(state.turns[0].droppedAgentIds ?? [])].sort()).toEqual(['B', 'C']);
      expect(noteBody(state.turns[0], agents)).toBe(
        `Paused after 10 agent turns so they don't loop. ${names} are waiting. Reply to continue.`,
      );
    }
  });

  it('settles from history: a task close event removes the pending row', () => {
    const opened = run([created('T-A', 'A', 'K1')]);
    const closed = run(
      [{ id: 'X1', type: 'task.cancelled', payload: { taskId: 'T-A', threadId: THREAD } }],
      opened,
    );
    expect(closed.pending).toEqual([]);
  });

  it('leaves a real timeout of an agent that was not held as No response', () => {
    const opened = run([created('T-A', 'A', 'K1'), created('T-B', 'B', 'K1')]);
    const held = run([dropped('D1', { recipientAgentId: 'A' })], opened);
    const timed = chatReducer(held, { type: 'taskPhase', taskId: 'T-B', phase: 'stalled' });
    expect(timed.pending).toEqual(['T-A', 'T-B']);
    expect(timed.taskPhase['T-B']).toBe('stalled');
  });
});

describe("the user's pause of a room", () => {
  const run = (events: ThreadItem[], from = initialChatState) =>
    events.reduce(
      (state, event) => chatReducer(state, { type: 'event', event, threadId: THREAD }),
      from,
    );
  const paused: ThreadItem = {
    id: 'P1',
    type: 'room.paused',
    payload: { roomId: THREAD, threadId: THREAD, correlationId: 'P1', source: 'user' },
  };
  const held = (id: string, agentId: string): ThreadItem => ({
    id,
    type: 'room.wake_held',
    payload: { roomId: THREAD, pauseId: 'P1', sourceEventId: `M-${id}`, agentId },
  });
  const resumed: ThreadItem = {
    id: 'R1',
    type: 'room.pause_resumed',
    payload: { roomId: THREAD, threadId: THREAD, correlationId: 'P1', skippedAgentIds: [] },
  };
  const agents = [{ id: 'B', handle: 'bee' }] as Agent[];

  it('shows one continuable note that names the held agents, then marks it resumed', () => {
    const state = run([paused, held('H1', 'B'), held('H2', 'B'), paused]);
    expect(state.turns).toHaveLength(1);
    const note = state.turns[0];
    expect(isContinuablePause(note)).toBe(true);
    expect(noteBody(note, [])).toBe(`${USER_PAUSE_TEXT} 1 agent is waiting.`);
    expect(noteBody(note, agents)).toBe(`${USER_PAUSE_TEXT} @bee is waiting.`);
    expect(run([resumed], state).turns[0].resumed).toBe(true);
  });

  it('shows the note from a held wake whose room.paused is on an older page', () => {
    const state = run([held('H1', 'B'), paused]);
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0].droppedAgentIds).toEqual(['B']);
  });

  it('ignores the pause events of another room', () => {
    const other = { ...paused, payload: { ...paused.payload, threadId: 'other' } };
    const otherHeld = { ...held('H1', 'B'), payload: { roomId: 'other', pauseId: 'P1' } };
    expect(run([other, otherHeld]).turns).toEqual([]);
  });

  it('leaves no working state for a held message and works again once the replay starts', () => {
    const turn = { id: 'user-1', role: 'user' as const, text: 'hi @bee' };
    const sent = chatReducer(run([paused]), { type: 'sent', turn, quiet: true });
    const message: ThreadItem = {
      id: 'M-H1',
      type: 'message.received',
      payload: { threadId: THREAD, text: 'hi @bee' },
    };
    const waiting = run([message, held('H1', 'B')], sent);
    expect(waiting.working).toBe(false);
    expect(waiting.awaiting).toBe(0);
    const replay: ThreadItem = {
      id: 'C-T1',
      type: 'task.created',
      payload: { taskId: 'T1', threadId: THREAD, ownerAgentId: 'B' },
    };
    const working = run([resumed, replay], waiting);
    expect(working.working).toBe(true);
    expect(agentPendings(working)).toEqual([{ taskId: 'T1', agentId: 'B', phase: 'thinking' }]);
  });

  it('notes once a held wake whose message was gone on resume', () => {
    const gone: ThreadItem = {
      id: 'A1',
      type: 'agent_wake.event_abandoned',
      payload: { threadId: THREAD, code: 'source_missing', eventId: 'M9', agentId: 'B' },
    };
    const state = run([gone, { ...gone, id: 'A2' }]);
    expect(state.turns.map((t) => t.text)).toEqual([SOURCE_MISSING_TEXT]);
    expect(state.working).toBe(false);
  });
});

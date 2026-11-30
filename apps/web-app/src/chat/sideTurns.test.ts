import type { ApiEvent } from '../api';
import { COMPACTED_REASON, COMPACTED_TEXT } from './sideTurns';
import { initialThreadState, threadReducer, type ThreadState } from './threadReducer';

const T = 'TH1';

function ev(id: string, type: string, payload: Record<string, unknown>, at?: string): ApiEvent {
  return { id, type, payload: { threadId: T, ...payload }, ...(at ? { occurred_at: at } : {}) };
}

function stream(state: ThreadState, ...events: ApiEvent[]): ThreadState {
  return events.reduce(
    (s, event) => threadReducer(s, { type: 'event', event, threadId: T }),
    state,
  );
}

const sent = (text: string): ThreadState =>
  threadReducer(initialThreadState, {
    type: 'sent',
    turn: { id: 'user-1', role: 'user', text },
  });

describe('side questions', () => {
  it('never become the pending turn: the normal turn keeps waiting and ends on its own reply', () => {
    let state = sent('build it');
    state = stream(
      state,
      ev('E1', 'message.received', { text: 'build it' }),
      ev('E2', 'message.received', { text: 'why?', side: true }),
      ev('E3', 'task.created', { taskId: 'K1', ownerAgentId: 'A1' }),
      ev('E4', 'task.created', { taskId: 'K2', ownerAgentId: 'A1', side: true }),
    );
    expect(state.pending).toEqual(['K1']);
    expect(state.awaiting).toBe(0);
    state = stream(
      state,
      ev('E5', 'agent.reply', { taskId: 'K2', agentId: 'A1', text: 'because', side: true }),
      ev('E6', 'task.completed', { taskId: 'K2' }),
    );
    expect(state.working).toBe(true);
    expect(state.pending).toEqual(['K1']);
    state = stream(state, ev('E7', 'agent.reply', { taskId: 'K1', agentId: 'A1', text: 'done' }));
    expect(state.working).toBe(false);
    const shown = state.turns.map(({ role, text, side }) => ({ role, text, side }));
    expect(shown).toEqual([
      { role: 'user', text: 'build it', side: undefined },
      { role: 'user', text: 'why?', side: true },
      { role: 'agent', text: 'because', side: true },
      { role: 'agent', text: 'done', side: undefined },
    ]);
  });

  it('shows nothing and waits on nothing when the side task ends silent or fails', () => {
    const state = stream(
      initialThreadState,
      ev('E1', 'message.received', { text: 'why?', side: true }),
      ev('E2', 'task.created', { taskId: 'K2', side: true }),
      ev('E3', 'task.failed', { taskId: 'K2', code: 'internal' }),
    );
    expect(state.working).toBe(false);
    expect(state.turns.map((turn) => turn.role)).toEqual(['user']);
  });

  it('applies a replayed side reply once and keeps it in an older-page rebuild', () => {
    const reply = ev('E5', 'agent.reply', { taskId: 'K2', agentId: 'A1', text: 'b', side: true });
    let state = stream(initialThreadState, reply, reply);
    expect(state.turns).toHaveLength(1);
    const older = ev('E1', 'message.received', { text: 'q?', side: true });
    state = threadReducer(state, { type: 'prepend', events: [older], threadId: T });
    expect(state.turns.map((turn) => [turn.role, turn.side])).toEqual([
      ['user', true],
      ['agent', true],
    ]);
  });
});

describe('thread.compacted', () => {
  it('leaves the divider where the compaction happened, once', () => {
    const compacted = ev(
      'E3',
      'thread.compacted',
      { summaryUntil: 'x', turnCount: 2 },
      '2026-11-30T14:00:02Z',
    );
    const state = stream(
      initialThreadState,
      ev('E1', 'message.received', { text: 'a' }),
      compacted,
      ev('E4', 'message.received', { text: 'b' }),
      compacted,
    );
    expect(state.turns.map((turn) => turn.text)).toEqual(['a', COMPACTED_TEXT, 'b']);
    expect(state.turns[1]).toMatchObject({ role: 'note', reason: COMPACTED_REASON });
  });

  it("ignores another thread's compaction", () => {
    const other = { ...ev('E3', 'thread.compacted', {}), payload: { threadId: 'OTHER' } };
    expect(stream(initialThreadState, other).turns).toEqual([]);
  });
});

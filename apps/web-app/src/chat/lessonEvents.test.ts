import type { ThreadItem } from '../api';
import { chatReducer, initialChatState, type ChatState } from './chatState';

const THREAD = 'th-1';

function apply(state: ChatState, event: ThreadItem): ChatState {
  return chatReducer(state, { type: 'event', event, threadId: THREAD });
}

const served = (id: string, servedId: string, extra: Record<string, unknown> = {}): ThreadItem => ({
  id,
  type: 'brain.lesson_served',
  payload: {
    taskId: 't1',
    threadId: THREAD,
    agentId: 'a1',
    lessonId: 'L1',
    servedId,
    stage: 'before_call',
    title: 'Check the lockfile',
    workedCount: 3,
    ...extra,
  },
});

const reply: ThreadItem = {
  id: 'R1',
  type: 'agent.reply',
  payload: { taskId: 't1', threadId: THREAD, agentId: 'a1', text: 'done' },
};

const feedback = (verdict: unknown, extra: Record<string, unknown> = {}): ThreadItem => ({
  id: 'F1',
  type: 'task.feedback',
  payload: { taskId: 't1', threadId: THREAD, agentId: 'a1', verdict, ...extra },
});

const agentTurn = (state: ChatState) => state.turns.find((turn) => turn.role === 'agent');

describe('lesson markers', () => {
  it('attaches a marker served before the reply to the reply turn', () => {
    const state = apply(apply(initialChatState, served('E1', 'S1')), reply);
    expect(agentTurn(state)?.lessons).toEqual([
      { lessonId: 'L1', servedId: 'S1', title: 'Check the lockfile', workedCount: 3 },
    ]);
  });

  it('attaches a marker served after the reply to the existing turn', () => {
    const state = apply(apply(initialChatState, reply), served('E1', 'S1'));
    expect(agentTurn(state)?.lessons).toHaveLength(1);
  });

  it('shows one marker when the same serving is replayed under another event id', () => {
    const once = apply(apply(initialChatState, reply), served('E1', 'S1'));
    const twice = apply(apply(once, served('E1', 'S1')), served('E2', 'S1'));
    expect(agentTurn(twice)?.lessons).toHaveLength(1);
  });

  it('keeps distinct servings as separate markers', () => {
    const state = apply(
      apply(apply(initialChatState, reply), served('E1', 'S1')),
      served('E2', 'S2'),
    );
    expect(agentTurn(state)?.lessons).toHaveLength(2);
  });

  it('ignores servings of another thread, other tasks, or with a malformed payload', () => {
    const base = apply(initialChatState, reply);
    expect(apply(base, served('E1', 'S1', { threadId: 'other' })).turns).toEqual(base.turns);
    expect(agentTurn(apply(base, served('E2', 'S2', { taskId: 't9' })))?.lessons).toBeUndefined();
    expect(agentTurn(apply(base, served('E3', 'S3', { title: 7 })))?.lessons).toBeUndefined();
    expect(
      agentTurn(apply(base, served('E4', 'S4', { workedCount: 'x' })))?.lessons,
    ).toBeUndefined();
  });
});

describe('task feedback verdict', () => {
  it('sets the verdict on the task reply turn, before or after the reply', () => {
    expect(agentTurn(apply(apply(initialChatState, reply), feedback('down')))?.verdict).toBe(
      'down',
    );
    expect(agentTurn(apply(apply(initialChatState, feedback('up')), reply))?.verdict).toBe('up');
  });

  it('ignores an unknown verdict', () => {
    const state = apply(apply(initialChatState, reply), feedback('sideways'));
    expect(agentTurn(state)?.verdict).toBeUndefined();
  });

  it('ignores unknown event types', () => {
    const base = apply(initialChatState, reply);
    const other: ThreadItem = { id: 'X1', type: 'brain.something_else', payload: { taskId: 't1' } };
    expect(agentTurn(apply(base, other))).toEqual(agentTurn(base));
  });
});

describe('routine delivery', () => {
  const routine = { id: 'rt1', name: 'Daily digest', runThreadId: 'run-th', replyEventId: 'E9' };
  const delivered = (payload: Record<string, unknown>): ThreadItem => ({
    id: 'D1',
    type: 'agent.reply',
    payload: { threadId: THREAD, agentId: 'a1', text: 'Daily digest: hi', ...payload },
  });

  it('marks a delivered post with its routine and run', () => {
    const state = apply(initialChatState, delivered({ via: 'routine_delivery', routine }));
    expect(agentTurn(state)?.routine).toEqual(routine);
  });

  it('ignores a routine on another via or with a malformed routine', () => {
    const plain = apply(initialChatState, delivered({ routine }));
    expect(agentTurn(plain)?.routine).toBeUndefined();
    const bad = delivered({ via: 'routine_delivery', routine: { ...routine, runThreadId: 7 } });
    expect(agentTurn(apply(initialChatState, bad))?.routine).toBeUndefined();
  });
});

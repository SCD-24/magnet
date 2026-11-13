import type { ThreadItem } from '../api';
import {
  agentPendings,
  chatReducer,
  initialChatState,
  showsWorking,
  workingAgentIds,
} from './chatState';

const THREAD = 'room-1';

function apply(event: ThreadItem, state = initialChatState) {
  return chatReducer(state, { type: 'event', event, threadId: THREAD });
}

const created = (taskId: string, ownerAgentId: string): ThreadItem => ({
  id: `C-${taskId}`,
  type: 'task.created',
  payload: { taskId, threadId: THREAD, ownerAgentId },
});

const reply = (taskId: string, agentId: string): ThreadItem => ({
  id: `R-${taskId}`,
  type: 'agent.reply',
  payload: { taskId, threadId: THREAD, agentId, text: `hi from ${agentId}` },
});

const progress = (taskId: string): ThreadItem => ({
  id: `P-${taskId}-${String(Math.random())}`,
  type: 'task.progress',
  payload: { taskId, threadId: THREAD },
});

function twoAgents() {
  return apply(created('T2', 'B'), apply(created('T1', 'A')));
}

describe('agentPendings', () => {
  it('lists one placeholder per woken agent, in task order, all thinking', () => {
    expect(agentPendings(twoAgents())).toEqual([
      { taskId: 'T1', agentId: 'A', phase: 'thinking' },
      { taskId: 'T2', agentId: 'B', phase: 'thinking' },
    ]);
  });

  it('drops only the replying agent and keeps the others in place', () => {
    const next = apply(reply('T2', 'B'), twoAgents());
    expect(agentPendings(next).map((item) => item.agentId)).toEqual(['A']);
    expect(next.turns.map((turn) => turn.agentId)).toEqual(['B']);
  });

  it('skips a task without an owner', () => {
    const state = apply({
      id: 'C-T9',
      type: 'task.created',
      payload: { taskId: 'T9', threadId: THREAD },
    });
    expect(agentPendings(state)).toEqual([]);
  });
});

describe('failure agent', () => {
  const failed = (payload: Record<string, unknown>): ThreadItem => ({
    id: 'F-T1',
    type: 'task.failed',
    payload: { taskId: 'T1', threadId: THREAD, code: 'x', ...payload },
  });

  it('falls back to the owner from task.created when agentId is absent', () => {
    const next = apply(failed({}), apply(created('T1', 'A')));
    expect(next.turns.map((turn) => turn.agentId)).toEqual(['A']);
  });

  it('uses the payload agentId when present', () => {
    const next = apply(failed({ agentId: 'Z' }), apply(created('T1', 'A')));
    expect(next.turns.map((turn) => turn.agentId)).toEqual(['Z']);
  });

  it('names the owner when task.failed arrives before task.created', () => {
    const next = apply(created('T1', 'A'), apply(failed({})));
    expect(next.turns.map((turn) => turn.agentId)).toEqual(['A']);
  });
});

describe('per-agent phase', () => {
  it('moves one task to still and stalled without touching its sibling', () => {
    let state = twoAgents();
    state = chatReducer(state, { type: 'taskPhase', taskId: 'T1', phase: 'still' });
    expect(agentPendings(state).map((item) => item.phase)).toEqual(['still', 'thinking']);
    state = chatReducer(state, { type: 'taskPhase', taskId: 'T1', phase: 'stalled' });
    expect(agentPendings(state).map((item) => item.phase)).toEqual(['stalled', 'thinking']);
    expect(workingAgentIds(state)).toEqual(['B']);
    expect(showsWorking(state)).toBe(true);
  });

  it('stops showing working once every task has stalled', () => {
    let state = twoAgents();
    state = chatReducer(state, { type: 'taskPhase', taskId: 'T1', phase: 'stalled' });
    state = chatReducer(state, { type: 'taskPhase', taskId: 'T2', phase: 'stalled' });
    expect(showsWorking(state)).toBe(false);
    expect(workingAgentIds(state)).toEqual([]);
  });

  it('restarts only the clock of the task whose event arrived', () => {
    let state = twoAgents();
    state = chatReducer(state, { type: 'taskPhase', taskId: 'T1', phase: 'still' });
    state = chatReducer(state, { type: 'taskPhase', taskId: 'T2', phase: 'still' });
    const before = state.taskActivity;
    state = apply(progress('T1'), state);
    expect(state.taskPhase).toEqual({ T1: 'thinking', T2: 'still' });
    expect(state.taskActivity.T1).toBe((before.T1 ?? 0) + 1);
    expect(state.taskActivity.T2).toBe(before.T2);
  });

  it('forgets a finished task’s clock and ignores a late phase for it', () => {
    let state = apply(reply('T1', 'A'), twoAgents());
    expect(state.taskPhase).toEqual({ T2: 'thinking' });
    expect(state.taskActivity).toEqual({ T2: 0 });
    state = chatReducer(state, { type: 'taskPhase', taskId: 'T1', phase: 'stalled' });
    expect(state.taskPhase).toEqual({ T2: 'thinking' });
  });

  it('stops one task with a Stopped note once cancelled and leaves the other pending', () => {
    const stopping = chatReducer(twoAgents(), { type: 'stopping', taskIds: ['T1'] });
    const cancelled = { id: 'X-T1', type: 'task.cancelled', payload: { taskId: 'T1' } };
    const state = apply(cancelled, stopping);
    expect(agentPendings(state).map((item) => item.agentId)).toEqual(['B']);
    expect(state.turns.filter((turn) => turn.role === 'note')).toHaveLength(1);
    expect(state.working).toBe(true);
  });

  it('neither shows nor closes on a room post made by the task of this thread', () => {
    const post: ThreadItem = {
      id: 'P1',
      type: 'agent.reply',
      payload: { taskId: 'T1', threadId: 'other-room', agentId: 'A', text: 'hi', via: 'room_post' },
    };
    const state = apply(post, apply(created('T1', 'A')));
    expect(state.turns).toEqual([]);
    expect(state.pending).toEqual(['T1']);
  });
});

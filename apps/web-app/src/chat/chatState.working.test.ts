import type { ThreadItem } from '../api';
import { chatReducer, initialChatState, workingAgentIds } from './chatState';

const THREAD = 'th';

function apply(event: ThreadItem, state = initialChatState) {
  return chatReducer(state, { type: 'event', event, threadId: THREAD });
}

describe('workingAgentIds', () => {
  const created = (taskId: string, ownerAgentId?: string): ThreadItem => ({
    id: `C-${taskId}`,
    type: 'task.created',
    payload: { taskId, threadId: THREAD, ...(ownerAgentId ? { ownerAgentId } : {}) },
  });
  const finish = (type: string, taskId: string): ThreadItem => ({
    id: `${type}-${taskId}`,
    type,
    payload: { taskId, threadId: THREAD },
  });

  it('marks the owner of a created task and lets two agents work at once', () => {
    expect(workingAgentIds(initialChatState)).toEqual([]);
    const one = apply(created('T1', 'A'));
    expect(workingAgentIds(one)).toEqual(['A']);
    const two = apply(created('T2', 'B'), one);
    expect(workingAgentIds(two)).toEqual(['A', 'B']);
    expect(workingAgentIds(apply(created('T3', 'A'), two))).toEqual(['A', 'B']);
  });

  it('ignores a task without an owner', () => {
    expect(workingAgentIds(apply(created('T1')))).toEqual([]);
  });

  it('clears when the task completes, fails or is cancelled', () => {
    for (const type of ['task.completed', 'task.failed', 'task.cancelled']) {
      const state = apply(created('T1', 'A'));
      expect(workingAgentIds(apply(finish(type, 'T1'), state))).toEqual([]);
    }
    const both = apply(created('T2', 'B'), apply(created('T1', 'A')));
    expect(workingAgentIds(apply(finish('task.completed', 'T1'), both))).toEqual(['B']);
  });

  it('excludes everyone while the turn is stalled', () => {
    const state = apply(created('T1', 'A'));
    const stalled = chatReducer(state, { type: 'phase', phase: 'stalled' });
    expect(workingAgentIds(stalled)).toEqual([]);
  });
});

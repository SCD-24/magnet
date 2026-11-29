import type { ThreadItem } from '../api';
import type { AliveStatus } from '@magnet/runtime-contracts';
import { chatReducer, initialChatState, pendingView, workingAgentIds } from './chatState';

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

describe('routine delivery', () => {
  const delivered: ThreadItem = {
    id: 'D1',
    type: 'agent.reply',
    payload: {
      threadId: THREAD,
      agentId: 'A',
      text: 'Digest: hi',
      via: 'routine_delivery',
      routine: { id: 'rt1', name: 'Digest', runThreadId: 'run', replyEventId: 'E9' },
    },
  };

  it('neither opens nor closes a working state', () => {
    const idle = apply(delivered);
    expect(idle.working).toBe(false);
    expect(idle.turns).toHaveLength(1);
    const busy = apply({
      id: 'C',
      type: 'task.created',
      payload: { taskId: 'T1', threadId: THREAD, ownerAgentId: 'A' },
    });
    const after = apply(delivered, busy);
    expect(after.working).toBe(true);
    expect(workingAgentIds(after)).toEqual(['A']);
  });
});

describe('work-item budget notice', () => {
  const notice: ThreadItem = {
    id: 'N1',
    type: 'agent.reply',
    payload: {
      threadId: THREAD,
      agentId: 'A',
      text: 'Work item X reached its wake limit.',
      via: 'work_item_notice',
      notice: { itemId: 'X', scope: 'item', noticeKey: 'X:item' },
    },
  };

  it('shows as a turn but does not clear a working state', () => {
    const busy = apply({
      id: 'C',
      type: 'task.created',
      payload: { taskId: 'T1', threadId: THREAD, ownerAgentId: 'A' },
    });
    const after = apply(notice, busy);
    expect(after.turns).toHaveLength(1);
    expect(after.working).toBe(true);
    expect(workingAgentIds(after)).toEqual(['A']);
  });
});

describe('queued alive frames', () => {
  const created: ThreadItem = {
    id: 'C-T1',
    type: 'task.created',
    payload: { taskId: 'T1', threadId: THREAD, ownerAgentId: 'A' },
  };

  it('moves a pending task to queued, and a plain frame back to thinking', () => {
    const state = apply(created);
    const queued = chatReducer(state, { type: 'alive', taskId: 'T1', queued: true });
    expect(queued.taskPhase['T1']).toBe('queued');
    expect(queued.phase).toBe('queued');
    const plain = chatReducer(queued, { type: 'alive', taskId: 'T1' });
    expect(plain.taskPhase['T1']).toBe('thinking');
    expect(plain.phase).toBe('thinking');
  });

  it('ignores a queued frame of a task that is not pending', () => {
    const state = chatReducer(initialChatState, { type: 'alive', taskId: 'T9', queued: true });
    expect(state).toBe(initialChatState);
  });
});

describe('alive status', () => {
  const created: ThreadItem = {
    id: 'C-T1',
    type: 'task.created',
    payload: { taskId: 'T1', threadId: THREAD, ownerAgentId: 'A' },
  };
  const retrying: AliveStatus = {
    kind: 'retrying',
    attempt: 2,
    maxAttempts: 6,
    delayMs: 30_000,
    reason: 'stalled',
  };
  const slow: AliveStatus = { kind: 'slow', waitingMs: 180_000 };
  const withStatus = (status: AliveStatus) =>
    chatReducer(apply(created), { type: 'alive', taskId: 'T1', status });

  it('stores a retrying status of a pending task', () => {
    const stored = withStatus(retrying).taskStatus?.['T1'];
    expect(stored).toMatchObject({
      kind: 'retrying',
      attempt: 2,
      maxAttempts: 6,
      reason: 'stalled',
    });
  });

  it('stores a slow status', () => {
    expect(withStatus(slow).taskStatus?.['T1']).toEqual(slow);
  });

  it('clears on the next plain alive frame', () => {
    const next = chatReducer(withStatus(retrying), { type: 'alive', taskId: 'T1' });
    expect(next.taskStatus?.['T1']).toBeUndefined();
  });

  it('clears on an event of the task', () => {
    const tool: ThreadItem = {
      id: 'E2',
      type: 'tool.started',
      payload: { taskId: 'T1', threadId: THREAD, toolName: 'x' },
    };
    expect(apply(tool, withStatus(slow)).taskStatus?.['T1']).toBeUndefined();
  });

  it('ignores a status of a task that is not pending', () => {
    const state = chatReducer(initialChatState, { type: 'alive', taskId: 'T9', status: slow });
    expect(state).toBe(initialChatState);
  });

  it('leaves state equal for a plain alive frame without a status', () => {
    const state = apply(created);
    const next = chatReducer(state, { type: 'alive', taskId: 'T1' });
    expect(next.taskStatus ?? {}).toEqual({});
  });

  it('puts the status on the pending view, and drops it once cleared', () => {
    const state = withStatus(retrying);
    expect(pendingView(state, false)?.status).toEqual(retrying);
    const plain = chatReducer(state, { type: 'alive', taskId: 'T1' });
    expect(pendingView(plain, false)?.status).toBeUndefined();
  });
});

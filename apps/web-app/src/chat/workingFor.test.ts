import type { ThreadItem } from '../api';
import { initialWorkingFor, workingForReducer, type WorkingForState } from './workingFor';

function message(id = 'M1', over: Record<string, unknown> = {}): ThreadItem {
  return {
    type: 'agent_message',
    id,
    thread_id: 'th',
    sender_agent_id: 'S',
    recipient_agent_id: 'R',
    correlation_id: 'C',
    hop: 0,
    text: 'do it',
    created_at: '2026-01-02T03:04:05.000Z',
    ...over,
  } as ThreadItem;
}

function created(taskId = 'T1', owner = 'R', threadId = 'th'): ThreadItem {
  return {
    id: `c-${taskId}`,
    type: 'task.created',
    payload: { taskId, ownerAgentId: owner, threadId },
  };
}

function event(type: string, payload: Record<string, unknown>, id = type): ThreadItem {
  return { id, type, payload };
}

function run(...items: ThreadItem[]): WorkingForState {
  return items.reduce(workingForReducer, initialWorkingFor);
}

const STARTED = { senderAgentId: 'S', messageId: 'M1', threadId: 'th', taskId: 'T1' };

describe('workingFor start', () => {
  it('starts on the woken agent task.created that follows the message', () => {
    expect(run(message(), created()).active).toEqual({ R: STARTED });
  });

  it('does not start on a task.created without a preceding message', () => {
    expect(run(created()).active).toEqual({});
  });

  it('ignores a task.created of another agent or thread', () => {
    expect(run(message(), created('T1', 'S')).active).toEqual({});
    expect(run(message(), created('T1', 'R', 'other')).active).toEqual({});
  });

  it('uses an offer once', () => {
    const state = run(message(), created(), event('agent.reply', { taskId: 'T1' }), created('T2'));
    expect(state.active).toEqual({});
  });

  it('keeps the latest message as the starter', () => {
    const state = run(message('M1'), message('M2'), created());
    expect(state.active.R.messageId).toBe('M2');
  });

  it('drops the offer of a message dropped at delivery', () => {
    const dropped = event('agent.message.dropped', { messageId: 'M1', reason: 'wake_limit' });
    expect(run(message(), dropped, created()).active).toEqual({});
  });

  it('ignores a malformed message item', () => {
    expect(run(message('M1', { hop: -1 }), created()).active).toEqual({});
  });
});

describe('workingFor clear', () => {
  it.each(['task.completed', 'task.failed', 'task.cancelled'])('clears on %s', (type) => {
    expect(run(message(), created(), event(type, { taskId: 'T1' })).active).toEqual({});
  });

  it('clears on the task id carried by the event row', () => {
    const done: ThreadItem = { id: 'd', type: 'task.completed', task_id: 'T1', payload: {} };
    expect(run(message(), created(), done).active).toEqual({});
  });

  it('keeps working through a room post of the task', () => {
    const post = event('agent.reply', { taskId: 'T1', agentId: 'R', via: 'room_post' });
    expect(run(message(), created(), post).active).toHaveProperty('R');
  });

  it('keeps working through a routine delivery by the same agent', () => {
    const post = event('agent.reply', { agentId: 'R', via: 'routine_delivery' });
    expect(run(message(), created(), post).active).toHaveProperty('R');
  });

  it('keeps working through a work-item budget notice for the same agent', () => {
    const notice = event('agent.reply', { agentId: 'R', via: 'work_item_notice' });
    expect(run(message(), created(), notice).active).toEqual({ R: STARTED });
  });

  it('clears on the agent reply, by task id or by agent id', () => {
    expect(run(message(), created(), event('agent.reply', { taskId: 'T1' })).active).toEqual({});
    expect(run(message(), created(), event('agent.reply', { agentId: 'R' })).active).toEqual({});
  });

  it('keeps working when another task finishes', () => {
    const state = run(message(), created(), event('task.completed', { taskId: 'T9' }));
    expect(state.active).toEqual({ R: STARTED });
  });

  it('does not start for a task that finished before its task.created', () => {
    const state = run(message(), event('task.completed', { taskId: 'T1' }), created());
    expect(state.active).toEqual({});
  });

  it('returns the same state for unrelated events', () => {
    const state = run(message(), created());
    expect(workingForReducer(state, event('approval.requested', {}))).toBe(state);
  });
});

import { ApiError, type ThreadItem } from '../api';
import { chatReducer, initialChatState, pendingView, type ChatState } from './chatState';
import {
  STOP_ERROR_REASON,
  STOP_FAILED_TEXT,
  runningTaskId,
  stopErrorText,
  stoppable,
} from './stopState';

const THREAD = 'th';

function apply(state: ChatState, event: ThreadItem): ChatState {
  return chatReducer(state, { type: 'event', event, threadId: THREAD });
}

const created = (taskId: string): ThreadItem => ({
  id: `C-${taskId}`,
  type: 'task.created',
  payload: { taskId, threadId: THREAD, ownerAgentId: 'A' },
});

const cancelled = (taskId: string): ThreadItem => ({
  id: `X-${taskId}`,
  type: 'task.cancelled',
  payload: { taskId, agentId: 'A', threadId: THREAD, reason: 'user' },
});

/** A running task T1 and a queued task T2 behind it. */
const twoTasks = apply(apply(initialChatState, created('T1')), created('T2'));

const notes = (state: ChatState) => state.turns.filter((turn) => turn.role === 'note');

describe('stop', () => {
  it('offers Stop for the running task only once its id is known', () => {
    const sent = chatReducer(initialChatState, {
      type: 'sent',
      turn: { id: 'u1', role: 'user', text: 'hi' },
    });
    expect(stoppable(sent)).toBe(false);
    expect(runningTaskId(twoTasks)).toBe('T1');
    expect(stoppable(twoTasks)).toBe(true);
  });

  it('shows Stopping… without closing the task or claiming Stopped.', () => {
    const state = chatReducer(twoTasks, { type: 'stopping', taskIds: ['T1'] });
    expect(pendingView(state, false)?.stop).toBe('stopping');
    expect(state.pending).toEqual(['T1', 'T2']);
    expect(notes(state)).toEqual([]);
    expect(stoppable(state)).toBe(false);
  });

  it('closes with Stopped. on task.cancelled, and the queued task keeps going', () => {
    const stopping = chatReducer(twoTasks, { type: 'stopping', taskIds: ['T1'] });
    const state = apply(stopping, cancelled('T1'));
    expect(notes(state).map((turn) => turn.text)).toEqual(['Stopped.']);
    expect(state.pending).toEqual(['T2']);
    expect(state.stopping).toEqual({});
    expect(pendingView(state, false)?.stop).toBeUndefined();
    expect(state.working).toBe(true);
  });

  it('closes every stopped task quietly, with no error', () => {
    const stopping = chatReducer(twoTasks, { type: 'stopping', taskIds: ['T1', 'T2'] });
    const state = apply(apply(stopping, cancelled('T1')), cancelled('T2'));
    expect(notes(state)).toHaveLength(2);
    expect(state.turns.some((turn) => turn.role === 'error' || turn.role === 'failure')).toBe(
      false,
    );
    expect(state.working).toBe(false);
  });

  it('says Still stopping… once the timeout fires, and keeps waiting', () => {
    const stopping = chatReducer(twoTasks, { type: 'stopping', taskIds: ['T1'] });
    const state = chatReducer(stopping, { type: 'stillStopping', taskId: 'T1' });
    expect(pendingView(state, false)?.stop).toBe('still');
    expect(state.pending).toEqual(['T1', 'T2']);
    expect(notes(apply(state, cancelled('T1')))).toHaveLength(1);
  });

  it('ignores a late timeout for a task that already stopped', () => {
    const stopped = apply(
      chatReducer(twoTasks, { type: 'stopping', taskIds: ['T1'] }),
      cancelled('T1'),
    );
    expect(chatReducer(stopped, { type: 'stillStopping', taskId: 'T1' })).toBe(stopped);
  });

  it('keeps the task pending and shows the error when the cancel request failed', () => {
    const stopping = chatReducer(twoTasks, { type: 'stopping', taskIds: ['T1'] });
    const state = chatReducer(stopping, { type: 'stopFailed', taskIds: ['T1'], message: 'Nope.' });
    expect(state.pending).toEqual(['T1', 'T2']);
    expect(pendingView(state, false)?.stop).toBeUndefined();
    expect(notes(state)).toEqual([]);
    const error = state.turns[state.turns.length - 1];
    expect(error).toMatchObject({ role: 'error', text: 'Error: Nope.', reason: STOP_ERROR_REASON });
    expect(stoppable(state)).toBe(true);
  });

  it('forgets the stop of a task that finished before the server cancelled it', () => {
    const stopping = chatReducer(twoTasks, { type: 'stopping', taskIds: ['T1'] });
    const reply: ThreadItem = {
      id: 'R1',
      type: 'agent.reply',
      payload: { taskId: 'T1', threadId: THREAD, agentId: 'A', text: 'done' },
    };
    expect(apply(stopping, reply).stopping).toEqual({});
  });

  it('marks only pending tasks as stopping', () => {
    expect(chatReducer(twoTasks, { type: 'stopping', taskIds: ['T9'] })).toBe(twoTasks);
  });
});

describe('stopErrorText', () => {
  it('uses the API error sentence, or a stop-specific one when the error is unknown', () => {
    expect(stopErrorText(new ApiError(404, 'not_found'))).toBe('That request no longer exists.');
    expect(stopErrorText(new ApiError(500, 'unknown'))).toBe(STOP_FAILED_TEXT);
    expect(stopErrorText(new TypeError('network'))).toBe(STOP_FAILED_TEXT);
  });
});

import { chatReducer, initialChatState } from './chatState';
import type { ThreadItem } from '../api';

const THREAD = 'room-1';

function apply(event: ThreadItem, state = initialChatState) {
  return chatReducer(state, { type: 'event', event, threadId: THREAD });
}

describe('task.failed upstream status', () => {
  it('keeps the numeric upstream status and the recorded message apart from the turn text', () => {
    const created = { id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId: THREAD } };
    const payload = {
      taskId: 'T1',
      code: 'provider',
      error: 'model provider rate limited (HTTP 429)',
    };
    const next = apply({ id: 'F1', type: 'task.failed', payload }, apply(created));
    expect(next.turns[0]).toMatchObject({
      code: 'provider',
      upstreamStatus: 429,
      text: '',
      failureMessage: 'model provider rate limited (HTTP 429)',
    });
    const plain = apply(
      { id: 'F2', type: 'task.failed', payload: { taskId: 'T1', code: 'provider', error: 'x' } },
      apply(created),
    );
    expect(plain.turns[0]?.upstreamStatus).toBeUndefined();
    const none = apply(
      { id: 'F3', type: 'task.failed', payload: { taskId: 'T1', code: 'provider' } },
      apply(created),
    );
    expect(none.turns[0]?.failureMessage).toBeUndefined();
  });
});

import { act } from '@testing-library/react';
import type { ThreadItem } from '../api';
import { STILL_WORKING_AFTER_MS } from './useTaskTimers';
import { latestPage, reply, settle, setup, taskCreated } from './historyChat-harness';
import { STALLED_AFTER_MS } from './useTaskTimers';

const options = [
  { id: 'a', label: 'Staging' },
  { id: 'b', label: 'Production' },
];
const asked = (id: string, threadId = 'TH1', taskId?: string): ThreadItem => ({
  id: 'E-' + id,
  type: 'question.asked',
  payload: {
    id,
    threadId,
    agentId: 'A1',
    question: 'Where?',
    options,
    ...(taskId ? { taskId } : {}),
  },
});
const settled = (id: string, type: string): ThreadItem => ({
  id: 'S-' + id,
  type,
  payload: { id, optionIds: ['a'] },
});

describe('useChat questions', () => {
  it('shows a streamed question and marks it answered by a later event', async () => {
    const latest = jest.fn().mockResolvedValue(latestPage([reply('E01')], null));
    const { view, handlers } = setup({ latest });
    await settle();
    act(() => handlers.current?.onEvent(asked('q1')));
    expect(view.result.current.questions.state.questions.map((q) => q.id)).toEqual(['q1']);
    act(() => handlers.current?.onEvent(settled('q1', 'question.answered')));
    expect(view.result.current.questions.state.ui['q1'].phase).toBe('answered');
  });

  it('shows only the questions still open after loading history', async () => {
    const page = latestPage([asked('q1'), asked('q2'), settled('q1', 'question.expired')], null);
    const { view } = setup({ latest: jest.fn().mockResolvedValue(page) });
    await settle();
    expect(view.result.current.questions.state.questions.map((q) => q.id)).toEqual(['q2']);
  });

  it('ignores a question of another thread', async () => {
    const { view, handlers } = setup({
      latest: jest.fn().mockResolvedValue(latestPage([reply('E01')], null)),
    });
    await settle();
    act(() => handlers.current?.onEvent(asked('q9', 'OTHER')));
    expect(view.result.current.questions.state.questions).toEqual([]);
  });

  it('says a held message waits for the answer, then returns to queued once answered', async () => {
    const latest = jest.fn().mockResolvedValue(latestPage([], null, [taskCreated('T1', 'K1')]));
    const { view, handlers } = setup({ latest });
    await settle();
    act(() => handlers.current?.onEvent(asked('q1')));
    act(() => handlers.current?.onAlive?.('K1', true));
    expect(view.result.current.pending?.phase).toBe('queued-question');
    act(() =>
      handlers.current?.onEvent({
        id: 'E9',
        type: 'question.answered',
        payload: { id: 'q1', optionIds: ['a'] },
      }),
    );
    act(() => handlers.current?.onAlive?.('K1', true));
    expect(view.result.current.pending?.phase).toBe('queued');
  });

  it('does not call a working turn stalled while a question waits for the user', async () => {
    jest.useFakeTimers();
    try {
      const latest = jest.fn().mockResolvedValue(latestPage([], null, [taskCreated('T1', 'K1')]));
      const { view, handlers } = setup({ latest });
      await settle();
      act(() => handlers.current?.onEvent(asked('q1')));
      act(() => void jest.advanceTimersByTime(STILL_WORKING_AFTER_MS * 10));
      // Not 'still' or 'stalled': the row says it waits for the user's answer.
      expect(view.result.current.pending?.phase).toBe('question');
    } finally {
      jest.useRealTimers();
    }
  });

  it('holds the clock by agent when the question names no task, in a room', async () => {
    jest.useFakeTimers();
    try {
      const created = {
        ...taskCreated('T1', 'K1'),
        payload: { taskId: 'K1', threadId: 'TH1', ownerAgentId: 'A1' },
      };
      const latest = jest.fn().mockResolvedValue(latestPage([], null, [created]));
      const { view, handlers } = setup({ latest, deps: { room: { id: 'TH1' } as never } });
      await settle();
      act(() => handlers.current?.onEvent(asked('q1')));
      act(() => void jest.advanceTimersByTime(STALLED_AFTER_MS * 3));
      expect(view.result.current.state.owners['K1']).toBe('A1');
      expect(view.result.current.state.taskPhase['K1'] ?? 'thinking').toBe('thinking');
    } finally {
      jest.useRealTimers();
    }
  });

  it('holds the clock of the task that asked, in a room too', async () => {
    jest.useFakeTimers();
    try {
      const latest = jest.fn().mockResolvedValue(latestPage([], null, [taskCreated('T1', 'K1')]));
      const room = { id: 'TH1' } as never;
      const { view, handlers } = setup({ latest, deps: { room } });
      await settle();
      act(() => handlers.current?.onEvent(asked('q1', 'TH1', 'K1')));
      act(() => void jest.advanceTimersByTime(STALLED_AFTER_MS * 3));
      expect(view.result.current.state.taskPhase['K1'] ?? 'thinking').toBe('thinking');
    } finally {
      jest.useRealTimers();
    }
  });
});

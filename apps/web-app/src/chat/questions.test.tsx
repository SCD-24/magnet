import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { ApiError, type ThreadItem } from '../api';
import { Thread } from './Thread';
import { QuestionCards } from './QuestionCards';
import { useQuestionTap } from './questions';
import {
  applyQuestionEvent,
  initialQuestionsState,
  parseQuestion,
  replayQuestionEvents,
  useQuestions,
} from './questions';

const ASKED = {
  id: 'q1',
  threadId: 'TH',
  agentId: 'A1',
  question: 'Where should I deploy?',
  options: [
    { id: 'a', label: 'Staging', description: 'Safe.' },
    { id: 'b', label: 'Production' },
  ],
};
const asked = (extra: Record<string, unknown> = {}) => ({
  type: 'question.asked',
  payload: { ...ASKED, ...extra },
});
const answered = (id = 'q1') => ({ type: 'question.answered', payload: { id, optionIds: ['a'] } });
const expired = (id = 'q1') => ({ type: 'question.expired', payload: { id } });
const item = (event: { type: string; payload: object }, id = 'E1') =>
  ({ id, ...event }) as unknown as ThreadItem;

describe('question events', () => {
  it('parses a question and drops malformed ones', () => {
    expect(parseQuestion(ASKED)?.options).toHaveLength(2);
    expect(parseQuestion({ ...ASKED, options: [] })).toBeNull();
    expect(parseQuestion({ ...ASKED, options: [{ id: 'a' }, null, 4] })).toBeNull();
    expect(parseQuestion({ ...ASKED, question: '' })).toBeNull();
    expect(parseQuestion({ ...ASKED, multiple: true })?.multiple).toBe(true);
  });

  it('adds a question once, ignores other threads and malformed events', () => {
    const one = applyQuestionEvent(initialQuestionsState, asked(), 'TH');
    expect(one.questions).toHaveLength(1);
    expect(one.ui['q1']).toEqual({ phase: 'idle' });
    expect(applyQuestionEvent(one, asked(), 'TH')).toBe(one);
    expect(applyQuestionEvent(initialQuestionsState, asked(), 'OTHER').questions).toHaveLength(0);
    expect(
      applyQuestionEvent(initialQuestionsState, asked({ options: [] }), 'TH').questions,
    ).toEqual([]);
  });

  it('marks a question answered elsewhere and removes an expired one for good', () => {
    const one = applyQuestionEvent(initialQuestionsState, asked(), 'TH');
    const done = applyQuestionEvent(one, answered(), 'TH');
    expect(done.ui['q1']).toEqual({ phase: 'answered', answeredIds: ['a'] });
    expect(applyQuestionEvent(initialQuestionsState, answered(), 'TH').questions).toEqual([]);
    const gone = applyQuestionEvent(one, expired(), 'TH');
    expect(gone.questions).toEqual([]);
    expect(applyQuestionEvent(gone, asked(), 'TH').questions).toEqual([]);
  });

  it('replays history so only open questions show, in any order', () => {
    const open = asked({ id: 'q2' });
    const shown = replayQuestionEvents(initialQuestionsState, [expired(), asked(), open], 'TH');
    expect(shown.questions.map((one) => one.id)).toEqual(['q2']);
    const reversed = replayQuestionEvents(initialQuestionsState, [answered(), asked()], 'TH');
    expect(reversed.questions).toEqual([]);
  });

  it('does not show a question whose answer came on a newer page than its ask', () => {
    const latest = replayQuestionEvents(initialQuestionsState, [answered()], 'TH');
    expect(replayQuestionEvents(latest, [asked()], 'TH').questions).toEqual([]);
    const live = applyQuestionEvent(initialQuestionsState, expired(), 'TH');
    expect(replayQuestionEvents(live, [asked()], 'TH').questions).toEqual([]);
  });

  it('keeps a card on screen when a catch-up replays its answer, and drops it on expiry', () => {
    const shown = applyQuestionEvent(initialQuestionsState, asked(), 'TH');
    const kept = replayQuestionEvents(shown, [asked(), answered()], 'TH');
    expect(kept.ui['q1']).toEqual({ phase: 'answered', answeredIds: ['a'] });
    expect(replayQuestionEvents(shown, [expired()], 'TH').questions).toEqual([]);
  });
});

function setup(answer: jest.Mock | undefined) {
  const onUnauthorized = jest.fn();
  const api = answer ? { answerQuestion: answer } : {};
  const hook = renderHook(() =>
    useQuestions({ api: api as never, threadId: 'TH', onUnauthorized }),
  );
  act(() => hook.result.current.ingest([item(asked())], false));
  return { hook, onUnauthorized };
}

const send = async (hook: ReturnType<typeof setup>['hook']) => {
  act(() => hook.result.current.answer(hook.result.current.state.questions[0], ['a']));
  await act(async () => undefined);
};

describe('useQuestions', () => {
  it('ignores items that are not question events', () => {
    const { hook } = setup(jest.fn());
    act(() =>
      hook.result.current.ingest([item({ type: 'task.created', payload: {} }, 'E2')], false),
    );
    expect(hook.result.current.state.questions).toHaveLength(1);
  });

  it('sends the option ids and shows the card answered', async () => {
    const answer = jest.fn().mockResolvedValue(undefined);
    const { hook } = setup(answer);
    await send(hook);
    expect(answer).toHaveBeenCalledWith('q1', ['a']);
    expect(hook.result.current.state.ui['q1']).toEqual({ phase: 'answered', answeredIds: ['a'] });
  });

  it('shows submitting while the call is in flight', () => {
    const { hook } = setup(jest.fn().mockReturnValue(new Promise(() => undefined)));
    act(() => hook.result.current.answer(hook.result.current.state.questions[0], ['a']));
    expect(hook.result.current.state.ui['q1'].phase).toBe('submitting');
  });

  it('shows an error and lets the user retry when the call fails', async () => {
    const { hook } = setup(jest.fn().mockRejectedValue(new ApiError(500, 'unknown')));
    await send(hook);
    expect(hook.result.current.state.ui['q1']).toEqual({ phase: 'error' });
  });

  it('keeps the chosen ids when a 409 follows an answered event', async () => {
    let fail: (error: unknown) => void = () => undefined;
    const pending = new Promise<void>((_, reject) => (fail = reject));
    const { hook } = setup(jest.fn().mockReturnValue(pending));
    act(() => hook.result.current.answer(hook.result.current.state.questions[0], ['a']));
    act(() => hook.result.current.ingest([item(answered(), 'E3')], false));
    await act(async () => fail(new ApiError(409, 'conflict')));
    expect(hook.result.current.state.ui['q1']).toEqual({ phase: 'answered', answeredIds: ['a'] });
  });

  it('lets the user retry after an error', async () => {
    const answer = jest
      .fn()
      .mockRejectedValueOnce(new ApiError(500, 'unknown'))
      .mockResolvedValueOnce(undefined);
    const { hook } = setup(answer);
    await send(hook);
    await send(hook);
    expect(answer).toHaveBeenCalledTimes(2);
    expect(hook.result.current.state.ui['q1'].phase).toBe('answered');
  });

  it('forgets the questions of a thread when the thread changes', () => {
    const api = {} as never;
    const hook = renderHook(
      (threadId: string) => useQuestions({ api, threadId, onUnauthorized: jest.fn() }),
      { initialProps: 'TH' },
    );
    act(() => hook.result.current.ingest([item(asked())], false));
    hook.rerender('OTHER');
    hook.rerender('TH');
    expect(hook.result.current.state.questions).toEqual([]);
  });

  it('says so when the endpoint is missing on this client or the user may not answer', async () => {
    const missing = setup(undefined);
    await send(missing.hook);
    expect(missing.hook.result.current.state.ui['q1'].phase).toBe('error');
    const denied = setup(jest.fn().mockRejectedValue(new ApiError(403, 'unknown')));
    await send(denied.hook);
    expect(denied.hook.result.current.state.ui['q1'].error).toBe(
      'You are not allowed to answer this question.',
    );
  });

  it('treats 409 as already answered, 404 as gone and 401 as a signed-out session', async () => {
    const conflict = setup(jest.fn().mockRejectedValue(new ApiError(409, 'conflict')));
    await send(conflict.hook);
    expect(conflict.hook.result.current.state.ui['q1'].phase).toBe('answered');
    const gone = setup(jest.fn().mockRejectedValue(new ApiError(404, 'not_found')));
    await send(gone.hook);
    expect(gone.hook.result.current.state.questions).toEqual([]);
    const out = setup(jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized')));
    await send(out.hook);
    expect(out.onUnauthorized).toHaveBeenCalled();
    expect(out.hook.result.current.state.ui['q1'].phase).toBe('idle');
  });
});

describe('QuestionCards in a thread', () => {
  it('renders a card for an open question with the agent handle and sends the answer', async () => {
    const answer = jest.fn().mockResolvedValue(undefined);
    const { hook } = setup(answer);
    render(
      <Thread
        turns={[]}
        agents={[{ id: 'A1', handle: 'atlas', status: 'active' }]}
        questions={hook.result.current}
        empty={<p>Empty</p>}
      />,
    );
    expect(screen.queryByText('Empty')).toBeNull();
    expect(screen.getByRole('article', { name: '@atlas has a question' })).toBeVisible();
    fireEvent.click(screen.getByRole('radio', { name: 'Production' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    await act(async () => undefined);
    expect(answer).toHaveBeenCalledWith('q1', ['b']);
  });

  it('renders nothing without a controller and names an unknown agent neutrally', () => {
    const none = render(<QuestionCards agents={[]} />);
    expect(none.container).toBeEmptyDOMElement();
    const { hook } = setup(jest.fn());
    render(
      <ul>
        <QuestionCards questions={hook.result.current} agents={[]} />
      </ul>,
    );
    expect(screen.getByRole('article', { name: 'The agent has a question' })).toBeVisible();
  });
});

describe('useQuestionTap', () => {
  it('keeps one identity across renders so the stream is not restarted', () => {
    const dispatch = jest.fn();
    const ingest = jest.fn();
    const hook = renderHook(() => useQuestionTap(dispatch, ingest));
    const first = hook.result.current;
    hook.rerender();
    expect(hook.result.current).toBe(first);
    first({ type: 'event', event: item(asked()), threadId: 'TH' });
    expect(ingest).toHaveBeenCalledWith([expect.objectContaining({ id: 'E1' })], false);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

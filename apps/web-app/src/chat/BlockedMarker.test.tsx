import { render, screen } from '@testing-library/react';
import type { ThreadItem } from '../api';
import { chatReducer, initialChatState, type ChatState } from './chatState';
import { Thread } from './Thread';

const THREAD = 'th-1';
const NO_REASON = 'No reason was recorded.';

function apply(state: ChatState, event: ThreadItem): ChatState {
  return chatReducer(state, { type: 'event', event, threadId: THREAD });
}

const created: ThreadItem = {
  id: 'C1',
  type: 'task.created',
  payload: { taskId: 't1', threadId: THREAD, ownerAgentId: 'a1' },
};
const reply: ThreadItem = {
  id: 'R1',
  type: 'agent.reply',
  payload: { taskId: 't1', threadId: THREAD, agentId: 'a1', text: 'done' },
};
const completed: ThreadItem = {
  id: 'K1',
  type: 'task.completed',
  payload: { taskId: 't1', threadId: THREAD },
};

const failed: ThreadItem = {
  id: 'F1',
  type: 'task.failed',
  payload: { taskId: 't1', threadId: THREAD, code: 'provider', error: 'x' },
};

const decision = (id: string, payload: Record<string, unknown> = {}): ThreadItem => ({
  id,
  type: 'policy.decision',
  task_id: 't1',
  payload: {
    request_id: 'q1',
    tool_ref: 'shell@1:run',
    outcome: 'block',
    stage: 'judge',
    judge_reason: 'Deletes the backups',
    ...payload,
  },
});

function show(...events: ThreadItem[]): ChatState {
  const state = events.reduce(apply, initialChatState);
  render(<Thread turns={state.turns} agents={[]} />);
  return state;
}

describe('judge block marker', () => {
  it('words the block with its tool label and reason', () => {
    show(created, reply, decision('P1'));
    expect(screen.getByRole('status')).toHaveTextContent(
      'Blocked by the safety check: Command. Reason: Deletes the backups',
    );
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
  });

  it('shows one marker when the same event arrives live and in history', () => {
    show(created, reply, decision('P1'), decision('P1'));
    expect(screen.getAllByText(/Blocked by the safety check/)).toHaveLength(1);
  });

  it('shows a block that comes before the reply', () => {
    show(created, decision('P1'), reply);
    expect(screen.getAllByText(/Blocked by the safety check/)).toHaveLength(1);
  });

  it('shows markup in the reason as text', () => {
    show(created, reply, decision('P1', { judge_reason: '<b>x</b>' }));
    expect(screen.getByText(/Reason: <b>x<\/b>/)).toBeInTheDocument();
    expect(document.querySelector('.blocked-marker b')).toBeNull();
  });

  it.each([undefined, '', '   ', 7])('shows the fallback for reason %p', (judge_reason) => {
    show(created, reply, decision('P1', { judge_reason }));
    expect(screen.getByRole('status')).toHaveTextContent(`Command. Reason: ${NO_REASON}`);
  });

  it.each([
    ['allow', { outcome: 'allow' }],
    ['ask', { outcome: 'ask' }],
    ['another stage', { stage: 'static' }],
    ['a block of another stage', { outcome: 'block', stage: 'policy' }],
  ])('ignores %s', (_name, over) => {
    show(created, reply, decision('P1', over));
    expect(screen.queryByText(/Blocked by the safety check/)).toBeNull();
  });

  it('ignores a block of a task outside this thread', () => {
    show(created, reply, { ...decision('P1'), task_id: 't9' });
    expect(screen.queryByText(/Blocked by the safety check/)).toBeNull();
  });

  it.each([
    ['before the failure', ['block', 'fail']],
    ['after the failure', ['fail', 'block']],
    ['twice around the failure', ['block', 'fail', 'block']],
  ])('shows one marker with the reason on the failure turn: block %s', (_name, order) => {
    const events = order.map((kind) => (kind === 'fail' ? failed : decision('P1')));
    const state = show(created, ...events);
    expect(state.turns.map((turn) => turn.role)).toEqual(['failure']);
    expect(screen.getAllByText(/Blocked by the safety check/)).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Blocked by the safety check: Command. Reason: Deletes the backups',
    );
  });

  it('keeps the marker after the task completes', () => {
    const state = show(created, decision('P1'), reply, completed);
    expect(state.pending).toEqual([]);
    expect(screen.getAllByText(/Blocked by the safety check/)).toHaveLength(1);
  });
});

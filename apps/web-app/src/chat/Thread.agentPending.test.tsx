import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ThreadItem } from '../api';
import { chatReducer, initialChatState, type Turn } from './chatState';
import type { AgentPlaceholder } from './RoomPlaceholders';
import { pausedText } from './failureCopy';
import { Thread, type ThreadProps } from './Thread';

const ATLAS = { id: 'a1', handle: 'atlas' };
const BEA = { id: 'a2', handle: 'bea' };
const USER = { id: 'u1', role: 'user', text: 'both of you, go' } as Turn;

function placeholder(
  taskId: string,
  agent: AgentPlaceholder['agent'],
  phase: AgentPlaceholder['phase'] = 'thinking',
): AgentPlaceholder {
  return { taskId, agent, phase };
}

function renderRoom(props: Partial<ThreadProps> = {}) {
  const onCancelTask = jest.fn();
  const view = render(
    <Thread
      turns={[USER]}
      agents={[ATLAS, BEA] as ThreadProps['agents']}
      onCancelTask={onCancelTask}
      {...props}
    />,
  );
  return { ...view, onCancelTask };
}

describe('Thread room placeholders', () => {
  it('shows a thinking placeholder for every woken agent at once, in order', () => {
    renderRoom({ agentPending: [placeholder('T1', ATLAS), placeholder('T2', BEA)] });
    const dots = screen.getAllByRole('img').map((el) => el.getAttribute('aria-label'));
    expect(dots).toEqual(['@atlas is thinking…', '@bea is thinking…']);
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(
      '@atlas, @bea are thinking…',
    );
  });

  it('gives each working agent its own Stop button', () => {
    renderRoom({ agentPending: [placeholder('T1', ATLAS), placeholder('T2', BEA, 'still')] });
    expect(screen.getByRole('button', { name: 'Stop @atlas' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop @bea' })).toBeInTheDocument();
  });

  it('shows Still working for one agent only, and cancels just that task', () => {
    const { onCancelTask } = renderRoom({
      agentPending: [placeholder('T1', ATLAS, 'still'), placeholder('T2', BEA)],
    });
    expect(screen.getAllByText('Still working…')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Stop @atlas' }));
    expect(onCancelTask).toHaveBeenCalledTimes(1);
    expect(onCancelTask).toHaveBeenCalledWith('T1');
    expect(screen.getByRole('img', { name: '@bea is thinking…' })).toBeInTheDocument();
  });

  it('stalls one agent alone: its card, and the sibling keeps its placeholder', () => {
    const { onCancelTask } = renderRoom({
      agentPending: [placeholder('T1', ATLAS, 'stalled'), placeholder('T2', BEA)],
    });
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByRole('img', { name: '@bea is thinking…' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' }));
    expect(onCancelTask).toHaveBeenCalledWith('T1');
  });

  it('shows the approval wait for the agent that needs one', () => {
    renderRoom({ agentPending: [placeholder('T1', ATLAS, 'waiting'), placeholder('T2', BEA)] });
    expect(screen.getAllByText('Waiting for your approval.').length).toBeGreaterThan(0);
    expect(screen.getByRole('img', { name: '@bea is thinking…' })).toBeInTheDocument();
  });

  it('shows the desktop pause for the agent whose desktop the user holds', () => {
    const since = '2026-01-01T10:42:00.000Z';
    const paused = { ...placeholder('T1', ATLAS, 'paused'), pausedSince: since };
    renderRoom({ agentPending: [paused, placeholder('T2', BEA)] });
    expect(screen.getAllByText(pausedText(since)).length).toBeGreaterThan(0);
    expect(screen.getByRole('img', { name: '@bea is thinking…' })).toBeInTheDocument();
  });

  it('announces a reply as it posts, next to the agent still working', () => {
    const reply = { id: 'r1', role: 'agent', text: 'done', agentId: 'a2' } as Turn;
    renderRoom({ turns: [USER, reply], agentPending: [placeholder('T1', ATLAS)] });
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(
      '@bea replied. @atlas is thinking…',
    );
  });

  it('renders no placeholder once nobody is pending', () => {
    renderRoom({ agentPending: [] });
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('lists each agent own tool lines under its own row only', () => {
    const shell = { requestId: 'r1', label: 'Command', state: 'running' } as const;
    const files = { requestId: 'r2', label: 'File read', state: 'running' } as const;
    renderRoom({
      agentPending: [
        { ...placeholder('T1', ATLAS), tools: [shell] },
        { ...placeholder('T2', BEA), tools: [files] },
      ],
    });
    const [atlas, bea] = screen
      .getAllByRole('listitem')
      .filter((el) => el.className.includes('turn-streaming'));
    expect(within(atlas).getByText(/Command/)).toHaveTextContent('Command — running');
    expect(within(atlas).queryByText(/File read/)).toBeNull();
    expect(within(bea).getByText(/File read/)).toHaveTextContent('File read — running');
    expect(within(bea).queryByText(/Command/)).toBeNull();
  });

  it('shows an ended tool line as failed in its agent row', () => {
    const failed = { requestId: 'r1', label: 'Command', state: 'failed' } as const;
    renderRoom({ agentPending: [{ ...placeholder('T1', ATLAS), tools: [failed] }] });
    expect(screen.getByText(/Command/)).toHaveTextContent('Command — failed');
  });
});

describe('Thread room placeholders: delegates and last activity', () => {
  const NOW = Date.parse('2026-01-02T03:04:12.000Z');
  const lastAt = '2026-01-02T03:04:07.000Z';
  const link = { agentId: BEA.id, threadId: 'D1', messageId: 'D1' };
  const waiting: AgentPlaceholder = {
    ...placeholder('T1', ATLAS),
    delegates: [{ agent: BEA, step: 'Web search', lastAt, link }],
  };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('shows the delegate a member waits on, its step and age, and opens its chat', () => {
    const onOpenAgentChat = jest.fn();
    renderRoom({ agentPending: [waiting], onOpenAgentChat });
    expect(screen.getByText('Waiting on @bea: Web search.')).toBeInTheDocument();
    const age = screen.getByText('5 s');
    expect(age.tagName).toBe('TIME');
    expect(age.closest('p')).toHaveTextContent('Last activity 5 s ago.');
    fireEvent.click(screen.getByRole('button', { name: "View @bea's chat" }));
    expect(onOpenAgentChat).toHaveBeenCalledWith(link);
  });

  it('says the delegate thinks when no tool of its runs', () => {
    const thinking = { ...waiting, delegates: [{ agent: BEA, lastAt, link }] };
    renderRoom({ agentPending: [thinking] });
    expect(screen.getByText('Waiting on @bea: thinking.')).toBeInTheDocument();
  });

  it('ticks every age from one shared timer, outside any live region, and stops it on unmount', () => {
    const setInterval = jest.spyOn(window, 'setInterval');
    const clearInterval = jest.spyOn(window, 'clearInterval');
    const own = { ...placeholder('T2', BEA), facts: { lastAt, tools: [] } };
    const view = renderRoom({ agentPending: [waiting, own] });
    expect(screen.getAllByText('5 s')).toHaveLength(2);
    expect(setInterval).toHaveBeenCalledTimes(1);
    act(() => jest.advanceTimersByTime(1000));
    expect(screen.getAllByText('6 s')).toHaveLength(2);
    for (const age of screen.getAllByText('6 s')) {
      expect(age.closest('[aria-live], [role="status"]')).toBeNull();
    }
    view.unmount();
    expect(clearInterval).toHaveBeenCalledWith(setInterval.mock.results[0].value);
  });

  it('pauses the shared age timer while the document is hidden and catches up on return', () => {
    let hidden = false;
    jest.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    const view = renderRoom({ agentPending: [waiting] });
    expect(screen.getByText('5 s')).toBeInTheDocument();
    hidden = true;
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    act(() => jest.advanceTimersByTime(5000));
    expect(screen.getByText('5 s')).toBeInTheDocument();
    hidden = false;
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(screen.getByText('10 s')).toBeInTheDocument();
    view.unmount();
  });

  it('shows no age for a member that waits on the user or has no event yet', () => {
    const asking = { ...placeholder('T1', ATLAS, 'waiting'), facts: { lastAt, tools: [] } };
    renderRoom({ agentPending: [asking, placeholder('T2', BEA)] });
    expect(screen.queryByText(/Last activity/)).toBeNull();
  });
});

describe('room agent tool events', () => {
  const THREAD = 'room-th';
  const item = (type: string, payload: Record<string, unknown>): ThreadItem => ({
    id: `${type}-${JSON.stringify(payload)}`,
    type,
    payload: { threadId: THREAD, ...payload },
  });

  it('records each woken agent tool lines under its own task, and flips them on outcome', () => {
    const events = [
      item('task.created', { taskId: 'T1', ownerAgentId: 'a1' }),
      item('task.created', { taskId: 'T2', ownerAgentId: 'a2' }),
      item('tool.started', {
        taskId: 'T1',
        toolRef: 'shell@1:run',
        action: 'run',
        requestId: 'r1',
      }),
      item('tool.started', { taskId: 'T2', toolRef: 'http.get', action: 'get', requestId: 'r2' }),
      item('tool.outcome', {
        taskId: 'T1',
        toolRef: 'shell@1:run',
        requestId: 'r1',
        status: 'error',
      }),
    ];
    const state = events.reduce(
      (next, event) => chatReducer(next, { type: 'event', event, threadId: THREAD }),
      initialChatState,
    );
    expect(state.toolProgress?.['T1']).toEqual([
      { requestId: 'r1', label: 'Command', state: 'failed' },
    ]);
    expect(state.toolProgress?.['T2']).toEqual([
      { requestId: 'r2', label: 'Web page fetch', state: 'running' },
    ]);
  });
});

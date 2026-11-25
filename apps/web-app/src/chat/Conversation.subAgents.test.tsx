import type { SubAgentsResponse, SubAgentView } from '@magnet/api-contract';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { SubAgentsProvider } from '../agents/SubAgentsSection';
import { SUB_AGENTS_REFRESH_MS, SUB_AGENTS_SETTLE_DELAYS_MS } from '../agents/useSubAgents';
import type { Agent, Api, ThreadItem } from '../api';
import type { StreamHandlers } from '../stream';
import { Conversation } from './Conversation';

const AGENT: Agent = { id: '01HZX3Q8V0K6M2N4P5R7S9T1A1', handle: 'atlas', status: 'active' };
const HELPER: Agent = { id: '01HZX3Q8V0K6M2N4P5R7S9T1A2', handle: 'scout', status: 'active' };
const THREAD = '01HZX3Q8V0K6M2N4P5R7S9T1TH';
const TASK = '01HZX3Q8V0K6M2N4P5R7S9T1T1';
const OTHER_TASK = '01HZX3Q8V0K6M2N4P5R7S9T1T2';
const SUB = '01HZX3Q8V0K6M2N4P5R7S9T1S';

function sub(id: string, name: string, over: Partial<SubAgentView> = {}): SubAgentView {
  return {
    id: `${SUB}${id}`,
    name,
    status: 'running',
    depth: 1,
    parent_sub_agent_id: null,
    tools: [{ tool_id: 'files', actions: ['read'] }],
    skills: [{ key: 'pdf', name: 'pdf' }],
    isolation: 'none',
    workspace_path: null,
    workspace_changed: null,
    model_provider: null,
    model_id: null,
    model_tier: null,
    model_source: null,
    created_at: '2030-01-01T00:00:00.000Z',
    ended_at: null,
    ...over,
  };
}

const TREE = [
  sub('1', 'researcher'),
  sub('2', 'writer', { status: 'completed', ended_at: '2030-01-01T00:01:00.000Z' }),
  sub('3', 'fact-checker', { depth: 2, parent_sub_agent_id: `${SUB}1` }),
];

type Extra = { sub_agents?: number };
const event = (id: string, type: string, payload: Record<string, unknown>, extra: Extra = {}) => ({
  id: `01HZX3Q8V0K6M2N4P5R7S9T0${id}`,
  type,
  task_id: typeof payload['taskId'] === 'string' ? payload['taskId'] : null,
  payload: { threadId: THREAD, ...payload },
  occurred_at: '2030-01-01T00:00:00.000Z',
  ...extra,
});
const created = (taskId: string, extra?: Extra) =>
  event(`C${taskId.slice(-1)}`, 'task.created', { taskId, ownerAgentId: AGENT.id }, extra);
const reply = (taskId: string, text: string, extra?: Extra) =>
  event(`R${taskId.slice(-1)}`, 'agent.reply', { taskId, agentId: AGENT.id, text }, extra);
const completed = (taskId: string, extra?: Extra) =>
  event(`D${taskId.slice(-1)}`, 'task.completed', { taskId }, extra);
const failed = (taskId: string, extra?: Extra) =>
  event(`F${taskId.slice(-1)}`, 'task.failed', { taskId, code: 'provider' }, extra);
/** The list once the server cancelled what the ended task left running. */
const SETTLED = TREE.map((s) =>
  s.status === 'running' ? { ...s, status: 'cancelled' as const } : s,
);

/** A delegation the agent sent while its task ran, and the helper's result: one chain card. */
const delegation = (id: string, kind: 'delegation' | 'delegation_result'): ThreadItem => ({
  type: 'agent_message',
  id: `01HZX3Q8V0K6M2N4P5R7S9T0M${id}`,
  thread_id: THREAD,
  sender_agent_id: kind === 'delegation' ? AGENT.id : HELPER.id,
  recipient_agent_id: kind === 'delegation' ? HELPER.id : AGENT.id,
  correlation_id: '01HZX3Q8V0K6M2N4P5R7S9T0CR',
  hop: 1,
  kind,
  text: kind === 'delegation' ? 'please look this up' : 'here is what I found',
  created_at: '2030-01-01T00:00:00.000Z',
});

function setup(history?: ThreadItem[], listed: SubAgentsResponse = { sub_agents: TREE }) {
  const handlers: { current?: StreamHandlers } = {};
  const load = jest.fn().mockResolvedValue(listed);
  const api = {
    getLatestThreadEvents: jest
      .fn()
      .mockResolvedValue({ events: history ?? [], prevBefore: null, openTasks: [] }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    postMessage: jest.fn().mockResolvedValue(undefined),
  } as unknown as Api;
  const stream = (h: StreamHandlers) => {
    handlers.current = h;
    return () => undefined;
  };
  const reopen = history ? { threadId: THREAD, messageId: 'none' } : undefined;
  render(
    <SubAgentsProvider value={load}>
      <Conversation
        {...{ agent: AGENT, agents: [AGENT, HELPER], api, stream, reopen }}
        newId={() => THREAD}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        onOpenAgentChat={jest.fn()}
      />
    </SubAgentsProvider>,
  );
  const emit = (item: ThreadItem): void => act(() => handlers.current?.onEvent(item));
  /** The task's own alive frame: nothing about sub-agents on it. */
  const alive = (taskId: string): void => act(() => handlers.current?.onAlive?.(taskId));
  /** The stream repeated a sub-agent's alive frame for this task. */
  const subAgentAlive = (taskId: string): void =>
    act(() => {
      handlers.current?.onAlive?.(taskId);
      handlers.current?.onSubAgents?.(taskId);
    });
  return { load, emit, alive, subAgentAlive };
}

const settle = () => act(async () => undefined);
const advance = (ms: number) => act(async () => void jest.advanceTimersByTime(ms));
const sections = (): HTMLElement[] => screen.queryAllByRole('region', { name: 'Sub-agents' });

async function send(text = 'hello') {
  await settle();
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await settle();
}

describe('sub-agents in a conversation', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('shows none and asks for none in a thread with delegation cards and no sub-agents', async () => {
    const { load } = setup([
      created(TASK),
      delegation('1', 'delegation'),
      delegation('2', 'delegation_result'),
      reply(TASK, 'all done'),
      completed(TASK),
      created(OTHER_TASK),
      reply(OTHER_TASK, 'and again'),
      completed(OTHER_TASK),
    ]);
    await settle();
    expect(screen.getByText('please look this up')).toBeInTheDocument();
    expect(screen.getByText('all done')).toBeInTheDocument();
    await advance(SUB_AGENTS_REFRESH_MS * 5);
    expect(sections()).toHaveLength(0);
    expect(screen.queryByText(/sub-agent/i)).not.toBeInTheDocument();
    expect(load).not.toHaveBeenCalled();
  });

  it("lists a finished task's sub-agents once, on that task's reply and not on a card", async () => {
    const { load } = setup(
      [
        created(TASK, { sub_agents: 3 }),
        delegation('1', 'delegation'),
        reply(TASK, 'all done', { sub_agents: 3 }),
        completed(TASK, { sub_agents: 3 }),
        created(OTHER_TASK),
        reply(OTHER_TASK, 'no helpers here'),
        completed(OTHER_TASK),
      ],
      { sub_agents: SETTLED },
    );
    await settle();
    expect(sections()).toHaveLength(1);
    const turn = screen.getByText('all done').closest('li.turn-agent') as HTMLElement;
    const summary = within(turn).getByRole('button', { name: '3 sub-agents' });
    expect(summary).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelector('.agent-message-card .sub-agents')).toBeNull();
    fireEvent.click(summary);
    const parent = within(turn).getByText('researcher').closest('li.sub-agent') as HTMLElement;
    expect(within(parent).getByText('fact-checker').closest('ul')).toHaveClass(
      'sub-agent-children',
    );
    expect(within(turn).getByText('writer').closest('ul')).not.toHaveClass('sub-agent-children');
    await advance(SUB_AGENTS_REFRESH_MS * 5);
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(TASK);
  });

  it('shows them under a task that is still working, before any reply', async () => {
    const { load, emit, subAgentAlive } = setup();
    await send();
    emit(created(TASK));
    expect(sections()).toHaveLength(0);
    expect(load).not.toHaveBeenCalled();
    subAgentAlive(TASK);
    await settle();
    const working = document.querySelector('li.turn-streaming') as HTMLElement;
    expect(within(working).getByRole('button', { name: /3 sub-agents/ })).toBeInTheDocument();
    expect(document.querySelector('li.turn-agent:not(.turn-streaming)')).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("ignores the notice for a task that is not this thread's", async () => {
    const { load, emit, subAgentAlive } = setup();
    await send();
    emit(created(TASK));
    subAgentAlive(OTHER_TASK);
    await advance(SUB_AGENTS_REFRESH_MS);
    expect(sections()).toHaveLength(0);
    expect(load).not.toHaveBeenCalled();
  });

  it('reloads when the task is signalled again, and once more when it ends, staying open', async () => {
    const { load, emit, subAgentAlive } = setup();
    await send();
    emit(created(TASK));
    subAgentAlive(TASK);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: /3 sub-agents/ }));
    await advance(SUB_AGENTS_REFRESH_MS * 5);
    expect(load).toHaveBeenCalledTimes(1);
    subAgentAlive(TASK);
    subAgentAlive(TASK);
    await advance(SUB_AGENTS_REFRESH_MS);
    expect(load).toHaveBeenCalledTimes(2);
    const done = TREE.map((s) => ({ ...s, status: 'completed' as const }));
    load.mockResolvedValue({ sub_agents: done });
    emit(reply(TASK, 'finished', { sub_agents: 3 }));
    emit(completed(TASK, { sub_agents: 3 }));
    await advance(SUB_AGENTS_REFRESH_MS);
    const turn = screen.getByText('finished').closest('li.turn-agent') as HTMLElement;
    const summary = within(turn).getByRole('button', { name: '3 sub-agents' });
    expect(summary).toHaveAttribute('aria-expanded', 'true');
    expect(within(turn).getAllByText('Done')).toHaveLength(3);
    expect(sections()).toHaveLength(1);
    const calls = load.mock.calls.length;
    await advance(SUB_AGENTS_REFRESH_MS * 60);
    expect(load).toHaveBeenCalledTimes(calls);
  });

  it('learns of sub-agents from the reply when no alive frame was repeated', async () => {
    const { load, emit } = setup();
    await send();
    emit(created(TASK));
    emit(reply(TASK, 'quick one', { sub_agents: 1 }));
    await settle();
    const turn = screen.getByText('quick one').closest('li.turn-agent') as HTMLElement;
    expect(within(turn).getByRole('region', { name: 'Sub-agents' })).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("asks nothing more on the working task's own alive frames", async () => {
    const { load, emit, alive, subAgentAlive } = setup();
    await send();
    emit(created(TASK));
    subAgentAlive(TASK);
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
    alive(TASK);
    alive(TASK);
    await advance(SUB_AGENTS_REFRESH_MS * 2);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('reloads after a failed task, whose sub-agents the server cancels a moment later', async () => {
    const { load, emit, subAgentAlive } = setup();
    const [first = 0] = SUB_AGENTS_SETTLE_DELAYS_MS;
    await send();
    emit(created(TASK));
    subAgentAlive(TASK);
    await settle();
    emit(failed(TASK, { sub_agents: 3 }));
    await settle();
    // The list was asked for before the server cancelled the two still running.
    const card = document.querySelector('li.turn-failure') as HTMLElement;
    expect(within(card).getByRole('button', { name: '3 sub-agents · 2 running' })).toBeVisible();
    const calls = load.mock.calls.length;
    load.mockResolvedValue({ sub_agents: SETTLED });
    await advance(first);
    expect(load).toHaveBeenCalledTimes(calls + 1);
    expect(within(card).getByRole('button', { name: '3 sub-agents' })).toBeVisible();
    await advance(SUB_AGENTS_REFRESH_MS * 60);
    expect(load).toHaveBeenCalledTimes(calls + 1);
  });
});

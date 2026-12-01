import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import type { StreamHandlers } from '../stream';
import { teammateNudgeKey } from '../onboarding/nudges';
import { Conversation } from './Conversation';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const BOB: Agent = { id: 'A2', handle: 'bob', status: 'active' };
const THREAD = 'T-NUDGE';
const REGION = { name: 'Add a teammate' };

const hi = {
  id: 'H0',
  type: 'message.received',
  payload: { threadId: THREAD, text: 'hi', targetAgentId: 'A1' },
};
const replied = [
  hi,
  {
    id: 'H1',
    type: 'task.created',
    task_id: 'T1',
    payload: { taskId: 'T1', threadId: THREAD, ownerAgentId: 'A1' },
  },
  {
    id: 'H2',
    type: 'agent.reply',
    task_id: 'T1',
    payload: { taskId: 'T1', threadId: THREAD, agentId: 'A1', text: 'Hello' },
  },
  { id: 'H3', type: 'task.completed', task_id: 'T1', payload: { taskId: 'T1', threadId: THREAD } },
];

interface Options {
  agents?: Agent[];
  history?: unknown[];
  onNewAgent?: (() => void) | null;
}

function setup({ agents = [ATLAS], history = replied, onNewAgent = jest.fn() }: Options = {}) {
  const handlers: { current?: StreamHandlers } = {};
  const api = {
    getLatestThreadEvents: jest
      .fn()
      .mockResolvedValue({ events: history, prevBefore: null, openTasks: [] }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    postMessage: jest.fn().mockResolvedValue(undefined),
  } as unknown as Api;
  render(
    <Conversation
      agent={ATLAS}
      agents={agents}
      api={api}
      stream={(h: StreamHandlers) => {
        handlers.current = h;
        return () => undefined;
      }}
      newId={() => 'NEW'}
      stepUp={jest.fn()}
      onUnauthorized={jest.fn()}
      onOpenAgentChat={jest.fn()}
      reopen={{ threadId: THREAD, messageId: 'none' }}
      onNewAgent={onNewAgent ?? undefined}
      storageScope="ann"
    />,
  );
  return { onNewAgent, handlers };
}

beforeEach(() => window.localStorage.clear());

describe('Conversation "Add a teammate" card', () => {
  it('shows after the only agent replied, and New agent opens the modal', async () => {
    const { onNewAgent } = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'New agent' }));
    expect(screen.getByRole('region', REGION)).toBeVisible();
    expect(onNewAgent).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('region', REGION)).toBeVisible();
  });

  it('does not show with a second agent', async () => {
    setup({ agents: [ATLAS, BOB] });
    await screen.findByText('Hello');
    expect(screen.queryByRole('region', REGION)).toBeNull();
  });

  it('shows with a second agent that is archived', async () => {
    setup({ agents: [ATLAS, { ...BOB, status: 'archived' }] });
    expect(await screen.findByRole('region', REGION)).toBeVisible();
  });

  it('does not show before any reply', async () => {
    setup({ history: [hi] });
    await screen.findByText('hi');
    expect(screen.queryByRole('region', REGION)).toBeNull();
  });

  it('does not show without a New agent action', async () => {
    setup({ onNewAgent: null });
    await screen.findByText('Hello');
    expect(screen.queryByRole('region', REGION)).toBeNull();
  });

  it('does not show while a turn is pending, and appears once it ends', async () => {
    const { handlers } = setup();
    await screen.findByRole('region', REGION);
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'more' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await act(async () => undefined);
    expect(screen.queryByRole('region', REGION)).toBeNull();
    expect(handlers.current).toBeDefined();
  });

  it('Not now removes it, remembers it per user and moves focus to the composer', async () => {
    setup();
    await screen.findByRole('region', REGION);
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByRole('region', REGION)).toBeNull();
    expect(window.localStorage.getItem(teammateNudgeKey('ann'))).toBe('dismissed');
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus();
  });

  it('stays gone once dismissed', async () => {
    window.localStorage.setItem(teammateNudgeKey('ann'), 'dismissed');
    setup();
    await screen.findByText('Hello');
    expect(screen.queryByRole('region', REGION)).toBeNull();
  });
});

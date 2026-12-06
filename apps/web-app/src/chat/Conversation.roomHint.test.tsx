import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import { nudgeKey } from '../onboarding/nudges';
import { Conversation } from './Conversation';
import type { RoomHint } from './teammateNudgeSlot';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const BOB: Agent = { id: 'A2', handle: 'bob', status: 'active' };
const THREAD = 'T-HINT';
const REGION = { name: 'Room suggestion' };
const HINT = 'Put your agents in one room so they can work together.';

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

/** Makes `(max-width: 1023px)` match or not, as a viewport of that width would. */
function viewport(narrow: boolean): void {
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: narrow && query.includes('1023px'),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  })) as never;
}

interface Options {
  agents?: Agent[];
  history?: unknown[];
  roomHint?: RoomHint | null;
}

function setup({ agents = [ATLAS, BOB], history = replied, roomHint }: Options = {}) {
  const hint: RoomHint | undefined =
    roomHint === null
      ? undefined
      : (roomHint ?? { label: 'New room with all agents', onNewRoom: jest.fn() });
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
      stream={() => () => undefined}
      newId={() => 'NEW'}
      stepUp={jest.fn()}
      onUnauthorized={jest.fn()}
      onOpenAgentChat={jest.fn()}
      reopen={{ threadId: THREAD, messageId: 'none' }}
      storageScope="ann"
      roomHint={hint}
    />,
  );
  return { hint };
}

beforeEach(() => {
  window.localStorage.clear();
  viewport(true);
});
afterEach(() => {
  delete (window as { matchMedia?: unknown }).matchMedia;
});

describe('Conversation first-room card under 1024px (#327)', () => {
  it('shows after the agent replied and its button opens the prefilled dialog', async () => {
    const { hint } = setup();
    expect(await screen.findByRole('region', REGION)).toHaveTextContent(HINT);
    fireEvent.click(screen.getByRole('button', { name: 'New room with all agents' }));
    expect(hint?.onNewRoom).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('region', REGION)).toBeVisible();
  });

  it('names the count when more agents exist than a room holds', async () => {
    setup({ roomHint: { label: 'New room with 8 agents', onNewRoom: jest.fn() } });
    expect(await screen.findByRole('button', { name: 'New room with 8 agents' })).toBeVisible();
  });

  it('does not show on a desktop viewport, where the rail carries the hint', async () => {
    viewport(false);
    setup();
    await screen.findByText('Hello');
    expect(screen.queryByRole('region', REGION)).toBeNull();
  });

  it('does not show without a hint (one agent, or a room exists)', async () => {
    setup({ roomHint: null });
    await screen.findByText('Hello');
    expect(screen.queryByRole('region', REGION)).toBeNull();
  });

  it('shows in an empty thread, under the prompts, as part of the empty state', async () => {
    setup({ history: [] });
    expect(await screen.findByRole('region', REGION)).toBeVisible();
    expect(screen.getByRole('region', { name: 'Empty conversation' })).toContainElement(
      screen.getByRole('region', REGION),
    );
  });

  it('does not show after a message with no reply yet', async () => {
    setup({ history: [hi] });
    await screen.findByText('hi');
    expect(screen.queryByRole('region', REGION)).toBeNull();
  });

  it('does not show while a turn is pending', async () => {
    setup();
    await screen.findByRole('region', REGION);
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'more' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await act(async () => undefined);
    expect(screen.queryByRole('region', REGION)).toBeNull();
  });

  it('Not now removes it, stores the rail hint flag and moves focus to the composer', async () => {
    setup();
    await screen.findByRole('region', REGION);
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByRole('region', REGION)).toBeNull();
    expect(window.localStorage.getItem(nudgeKey('room', 'ann'))).toBe('dismissed');
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus();
  });

  it('stays gone once the rail hint was dismissed', async () => {
    window.localStorage.setItem(nudgeKey('room', 'ann'), 'dismissed');
    setup();
    await screen.findByText('Hello');
    expect(screen.queryByRole('region', REGION)).toBeNull();
  });
});

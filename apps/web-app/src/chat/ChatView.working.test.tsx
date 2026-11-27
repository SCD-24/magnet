import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Agent, Api, ApiEvent, ThreadItem } from '../api';
import type { StreamFactory, StreamHandlers } from '../stream';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };

const ROOM = {
  id: 'R1',
  title: 'Launch room',
  lead_agent_id: null,
  archived_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
};

const MESSAGE: ThreadItem = {
  type: 'agent_message',
  id: 'M1',
  thread_id: 'TH1',
  sender_agent_id: 'A1',
  recipient_agent_id: 'A2',
  correlation_id: 'C1',
  hop: 0,
  text: 'please review',
  created_at: '2026-01-02T03:04:05.000Z',
};

function setup() {
  Element.prototype.scrollIntoView = jest.fn();
  const subscribers: StreamHandlers[] = [];
  const stream: StreamFactory = (handlers) => {
    subscribers.push(handlers);
    return () => undefined;
  };
  const emit = (item: ThreadItem | ApiEvent): void =>
    act(() => subscribers.forEach((handlers) => handlers.onEvent(item)));
  const getLatestThreadEvents = jest.fn().mockImplementation(async (threadId: string) => ({
    events: threadId === 'TH1' ? [MESSAGE] : [],
    prevBefore: null,
    openTasks: [],
  }));
  const api = {
    getLatestThreadEvents,
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn(),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    listRooms: jest.fn().mockResolvedValue({ rooms: [ROOM], nextPageToken: '' }),
  } as unknown as Api;
  const view = render(
    <ChatView
      agents={[ATLAS, BOLT]}
      api={api}
      stream={stream}
      newId={() => 'ID'}
      stepUp={jest.fn()}
      onUnauthorized={jest.fn()}
    />,
  );
  return { emit, getLatestThreadEvents, ...view };
}

const created: ApiEvent = {
  id: 'E1',
  type: 'task.created',
  payload: { taskId: 'T1', ownerAgentId: 'A2', threadId: 'TH1' },
} as ApiEvent;
const completed: ApiEvent = {
  id: 'E2',
  type: 'task.completed',
  payload: { taskId: 'T1' },
} as ApiEvent;

describe('ChatView working-for status', () => {
  it('shows the dot-and-text status in the row, and clears it on completion', async () => {
    const { emit } = setup();
    await act(async () => undefined);
    emit(MESSAGE);
    emit(created);
    const row = screen.getByRole('button', { name: /@bolt/ });
    expect(within(row).getByText('Working for @atlas')).toBeInTheDocument();
    expect(row.querySelector('.working-dot')).toHaveAttribute('aria-hidden', 'true');
    expect(row.querySelector('.model-badge')).toBeNull();
    emit(completed);
    expect(screen.queryByText('Working for @atlas')).toBeNull();
    expect(screen.getByRole('button', { name: /^@bolt ?, done$/ })).toBeInTheDocument();
  });

  it('shows a status region in the header and View message opens the message', async () => {
    const { emit, getLatestThreadEvents } = setup();
    await act(async () => undefined);
    fireEvent.click(screen.getByRole('button', { name: '@bolt' }));
    await act(async () => undefined);
    emit(MESSAGE);
    emit(created);
    const status = screen
      .getAllByRole('status')
      .find((el) => el.classList.contains('chat-working-region')) as HTMLElement;
    expect(status).toHaveTextContent('Working for @atlas');
    const before = getLatestThreadEvents.mock.calls.length;
    await act(async () => {
      fireEvent.click(within(status).getByRole('button', { name: 'View message' }));
    });
    expect(getLatestThreadEvents.mock.calls.length).toBeGreaterThan(before);
    expect(getLatestThreadEvents).toHaveBeenLastCalledWith('TH1');
  });

  it('has no header status while nobody works', async () => {
    setup();
    await act(async () => undefined);
    expect(screen.queryByText('View message')).toBeNull();
  });
});

describe('ChatView blocked state', () => {
  const failed = { id: 'E3', type: 'task.failed', payload: { taskId: 'T1' } } as ApiEvent;
  const click = async (role: string, name: RegExp): Promise<void> => {
    await act(async () => {
      fireEvent.click(screen.getByRole(role, { name }));
    });
  };
  const boltMark = () =>
    screen.getByRole('button', { name: /@bolt/ }).querySelector('svg.agent-avatar');

  /** Opens @bolt's chat; `fail` then ends a task of theirs as failed. */
  async function openBolt() {
    const { emit } = setup();
    await act(async () => undefined);
    await click('button', /@bolt/);
    return () => {
      emit(created);
      emit(failed);
    };
  }

  it('stays on the open agent until its row is clicked again', async () => {
    const fail = await openBolt();
    fail();
    expect(boltMark()).toHaveAttribute('data-state', 'blocked');
    await click('button', /@bolt/);
    expect(boltMark()).not.toHaveAttribute('data-state');
  });

  it('clears when the user returns from a room to that agent by its row', async () => {
    const fail = await openBolt();
    await click('button', /Launch room/);
    fail();
    expect(boltMark()).toHaveAttribute('data-state', 'blocked');
    await click('button', /@bolt/);
    expect(boltMark()).not.toHaveAttribute('data-state');
  });

  it('clears when the open agent is chosen in the quick switcher', async () => {
    const fail = await openBolt();
    fail();
    await act(async () => {
      fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });
    });
    expect(boltMark()).toHaveAttribute('data-state', 'blocked');
    await click('option', /@\s*bolt/);
    expect(boltMark()).not.toHaveAttribute('data-state');
  });
});

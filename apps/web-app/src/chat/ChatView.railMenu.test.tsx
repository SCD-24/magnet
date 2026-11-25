import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Agent, Api, ApiEvent } from '../api';
import { readFixture } from '../test/contractFixtures';
import type { StreamHandlers } from '../stream';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };
const COBALT: Agent = { id: 'A3', handle: 'cobalt', status: 'active', version: 3 };
const SCOPE = 'ann';
const HIDDEN_KEY = `magnet.rail.hidden.${SCOPE}`;

let streams: StreamHandlers[] = [];

function fakeApi(): Api {
  return {
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
    setAgentModel: jest.fn().mockResolvedValue(readFixture('set-model.200.json')),
    getLatestThreadEvents: jest
      .fn()
      .mockResolvedValue({ events: [], prevBefore: null, openTasks: [] }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    listAllRoutines: jest.fn().mockResolvedValue([]),
    getNotificationPrefs: jest.fn().mockResolvedValue({
      quietStartMin: null,
      quietEndMin: null,
      timezone: 'UTC',
      batchWindowSecs: 900,
    }),
  } as unknown as Api;
}

const stream = (handlers: StreamHandlers) => {
  streams.push(handlers);
  return () => undefined;
};

async function renderChat(agents: Agent[] = [ATLAS, BOLT]) {
  const api = fakeApi();
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(
      <ChatView
        agents={agents}
        api={api}
        stream={stream}
        newId={() => 'ID'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        storageScope={SCOPE}
      />,
    );
  });
  return view as ReturnType<typeof render>;
}

const rail = () => within(screen.getByRole('navigation', { name: 'Agents' }));
const row = (name: string) => rail().getByRole('button', { name });
const item = (name: string) => screen.getByRole('menuitem', { name });

async function choose(rowName: string, itemName: string): Promise<void> {
  fireEvent.contextMenu(row(rowName));
  await act(async () => {
    fireEvent.click(item(itemName));
  });
}

function emitReply(agentId: string): void {
  const event: ApiEvent = { id: 'R1', type: 'agent.reply', payload: { agentId, threadId: 'x' } };
  act(() => streams.forEach((handlers) => handlers.onEvent(event)));
}

beforeEach(() => {
  streams = [];
  window.localStorage.clear();
  window.matchMedia = jest.fn().mockImplementation(() => ({
    matches: false,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  })) as never;
});

afterEach(() => {
  delete (window as { matchMedia?: unknown }).matchMedia;
});

describe('ChatView rail context menu', () => {
  it('Open details selects that agent and opens the panel', async () => {
    await renderChat();
    await choose('@bolt', 'Open details');
    expect(screen.getByRole('complementary', { name: '@bolt details' })).toBeInTheDocument();
    expect(screen.getByLabelText('Conversation with @bolt')).toBeInTheDocument();
  });

  it('Open details keeps an already open panel open and follows the agent', async () => {
    await renderChat();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Agent details', expanded: false }));
    });
    expect(screen.getByRole('complementary', { name: '@atlas details' })).toBeInTheDocument();
    await choose('@bolt', 'Open details');
    expect(screen.getByRole('complementary', { name: '@bolt details' })).toBeInTheDocument();
  });

  it('Hide removes the row and survives a remount via localStorage', async () => {
    const first = await renderChat();
    await choose('@bolt', 'Hide from sidebar');
    expect(rail().queryByRole('button', { name: '@bolt' })).not.toBeInTheDocument();
    expect(JSON.parse(window.localStorage.getItem(HIDDEN_KEY) ?? '[]')).toEqual(['A2']);
    first.unmount();
    await renderChat();
    expect(rail().queryByRole('button', { name: '@bolt' })).not.toBeInTheDocument();
    expect(row('@atlas')).toBeInTheDocument();
  });

  it('hiding the selected row moves the selection to another agent', async () => {
    await renderChat();
    await choose('@atlas', 'Hide from sidebar');
    expect(rail().queryByRole('button', { name: '@atlas' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Conversation with @bolt')).toBeInTheDocument();
    expect(row('@bolt')).toHaveAttribute('aria-current', 'true');
  });

  it('disables Hide for the last visible agent', async () => {
    await renderChat();
    await choose('@bolt', 'Hide from sidebar');
    fireEvent.contextMenu(row('@atlas'));
    expect(item('Hide from sidebar')).toHaveAttribute('aria-disabled', 'true');
  });

  it('drops the hidden flag of an archived agent, so an unarchived one is back in the list', async () => {
    window.localStorage.setItem(HIDDEN_KEY, JSON.stringify(['A2']));
    const archived: Agent = { ...BOLT, status: 'archived' };
    const props = {
      api: fakeApi(),
      stream,
      newId: () => 'ID',
      stepUp: jest.fn(),
      onUnauthorized: jest.fn(),
      storageScope: SCOPE,
    };
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(<ChatView {...props} agents={[ATLAS]} archivedAgents={[archived]} />);
    });
    expect(JSON.parse(window.localStorage.getItem(HIDDEN_KEY) ?? '[]')).toEqual([]);
    await act(async () => {
      view?.rerender(<ChatView {...props} agents={[ATLAS, BOLT]} archivedAgents={[]} />);
    });
    expect(row('@bolt')).toBeInTheDocument();
    expect(rail().queryByRole('button', { name: /Hidden/ })).not.toBeInTheDocument();
  });

  it('opens the first non-hidden agent on load and keeps the hidden one out of Teammates', async () => {
    window.localStorage.setItem(HIDDEN_KEY, JSON.stringify(['A1']));
    await renderChat();
    expect(screen.getByLabelText('Conversation with @bolt')).toBeInTheDocument();
    expect(rail().queryByRole('button', { name: '@atlas' })).not.toBeInTheDocument();
    expect(rail().getByRole('button', { name: 'Hidden (1)' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('selecting a hidden agent from the Hidden group keeps it out of Teammates', async () => {
    window.localStorage.setItem(HIDDEN_KEY, JSON.stringify(['A2']));
    await renderChat();
    await act(async () => {
      fireEvent.click(rail().getByRole('button', { name: 'Hidden (1)' }));
    });
    await act(async () => {
      fireEvent.click(row('@bolt'));
    });
    expect(screen.getByLabelText('Conversation with @bolt')).toBeInTheDocument();
    expect(rail().getByRole('button', { name: 'Hidden (1)' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(rail().getAllByRole('button', { name: '@bolt' })).toHaveLength(1);
    expect(row('@bolt')).toHaveAttribute('aria-current', 'true');
  });

  it('hiding with the selection in a collapsed Hidden group focuses the first main row', async () => {
    window.localStorage.setItem(HIDDEN_KEY, JSON.stringify(['A2']));
    await renderChat([ATLAS, BOLT, COBALT]);
    const toggle = () => rail().getByRole('button', { name: 'Hidden (1)' });
    await act(async () => {
      fireEvent.click(toggle());
    });
    await act(async () => {
      fireEvent.click(row('@bolt'));
    });
    await act(async () => {
      fireEvent.click(toggle());
    });
    await choose('@atlas', 'Hide from sidebar');
    expect(document.activeElement).toBe(row('@cobalt'));
  });

  it('shows every agent and no Hidden group when every agent is flagged hidden', async () => {
    window.localStorage.setItem(HIDDEN_KEY, JSON.stringify(['A1', 'A2']));
    await renderChat();
    expect(screen.getByLabelText('Conversation with @atlas')).toBeInTheDocument();
    expect(row('@atlas')).toBeInTheDocument();
    expect(row('@bolt')).toBeInTheDocument();
    expect(rail().queryByRole('button', { name: /Hidden/ })).toBeNull();
  });

  it('shows an unread dot for a reply from another agent until Mark read', async () => {
    await renderChat();
    emitReply('A1');
    expect(row('@atlas')).not.toHaveAttribute('data-unread');
    emitReply('A2');
    expect(row('@bolt')).toHaveAttribute('data-unread', '');
    await choose('@bolt', 'Mark read');
    expect(row('@bolt')).not.toHaveAttribute('data-unread');
  });
});

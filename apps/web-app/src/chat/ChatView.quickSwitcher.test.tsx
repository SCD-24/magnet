import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import type { Agent, Api } from '../api';
import { readFixture } from '../test/contractFixtures';
import { ChatView } from './ChatView';
import { saveIds } from './railPrefs';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };
const ROOM = {
  id: 'R1',
  title: 'Launch room',
  lead_agent_id: null,
  archived_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
} as unknown as Room;

async function renderChat(onNewAgent?: () => void) {
  const api = {
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
    getLatestThreadEvents: jest
      .fn()
      .mockResolvedValue({ events: [], prevBefore: null, openTasks: [] }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    listRooms: jest.fn().mockResolvedValue({ rooms: [ROOM], nextPageToken: '' }),
  };
  await act(async () => {
    render(
      <ChatView
        agents={[ATLAS, BOLT]}
        api={api as unknown as Api}
        stream={() => () => undefined}
        newId={() => 'ID'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        onNewAgent={onNewAgent}
      />,
    );
  });
}

const openWithShortcut = () => fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });

beforeEach(() => window.localStorage.clear());

describe('ChatView quick switcher', () => {
  it('renders the rail trigger with its aria attributes and opens the dialog on click', async () => {
    await renderChat();
    const trigger = screen.getByRole('button', { name: 'Jump to…' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveAttribute('aria-keyshortcuts', 'Control+K');
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: 'Jump to' })).toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
  });

  it('opens on Ctrl+K and choosing an agent selects it', async () => {
    await renderChat();
    await act(async () => {
      openWithShortcut();
    });
    expect(screen.getByRole('dialog', { name: 'Jump to' })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: /@\s*bolt/ }));
    });
    expect(screen.queryByRole('dialog', { name: 'Jump to' })).toBeNull();
    expect(screen.getByRole('heading', { name: '@bolt' })).toBeInTheDocument();
  });

  it('unhides a hidden agent that is chosen', async () => {
    saveIds('hidden', 'default', ['A2']);
    await renderChat();
    expect(screen.queryByRole('button', { name: '@bolt' })).toBeNull();
    await act(async () => {
      openWithShortcut();
    });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'bolt' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: /@\s*bolt/ }));
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '@bolt' })).toBeInTheDocument());
  });

  it('choosing a room opens it in the rail', async () => {
    await renderChat();
    await act(async () => {
      openWithShortcut();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: /Launch\s*room/ }));
    });
    expect(screen.queryByRole('dialog', { name: 'Jump to' })).toBeNull();
    expect(document.querySelector('.room-list [aria-current="true"]')).not.toBeNull();
  });

  it('New agent calls onNewAgent', async () => {
    const onNewAgent = jest.fn();
    await renderChat(onNewAgent);
    fireEvent.click(screen.getByRole('button', { name: 'Jump to…' }));
    fireEvent.click(screen.getByRole('option', { name: 'New agent' }));
    expect(onNewAgent).toHaveBeenCalledTimes(1);
  });
});

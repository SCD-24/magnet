import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { ApiError, type Agent, type Api } from '../api';
import { readFixture } from '../test/contractFixtures';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 4 };
const CRUX: Agent = { id: 'A3', handle: 'crux', status: 'archived', version: 5 };
const HELP =
  "Messages from Slack, Teams, SMS or email that don't @mention an agent go to your default agent.";

function fakeApi(): Api {
  return {
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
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
    archiveAgent: jest.fn(),
    unarchiveAgent: jest.fn(),
    deleteAgentPermanently: jest.fn(),
    setDefaultAgent: jest.fn().mockResolvedValue({ defaultAgentId: 'A2' }),
  } as unknown as Api;
}

/** Keeps the default agent like the session does, so the panel follows a change. */
function Harness({ api }: { api: Api }) {
  const [defaultId, setDefaultId] = useState('A1');
  // Passed as a spread: ChatViewProps gains this callback in a later change.
  const sessionDefault = { onDefaultChanged: setDefaultId };
  return (
    <ChatView
      agents={[ATLAS, BOLT]}
      archivedAgents={[CRUX]}
      defaultAgentId={defaultId}
      {...sessionDefault}
      onAgentPlaced={jest.fn()}
      onAgentRemoved={jest.fn()}
      api={api}
      stream={() => () => undefined}
      newId={() => 'ID'}
      stepUp={jest.fn()}
      onUnauthorized={jest.fn()}
      storageScope="ann"
    />
  );
}

async function renderChat(api = fakeApi()) {
  await act(async () => {
    render(<Harness api={api} />);
  });
  return { api };
}

const rail = () => within(screen.getByRole('navigation', { name: 'Agents' }));
const makeDefault = () => screen.queryByRole('button', { name: 'Make default agent' });

async function openPanel(rowName: string): Promise<void> {
  fireEvent.contextMenu(rail().getByRole('button', { name: new RegExp(`^${rowName}`) }));
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open details' }));
  });
}

beforeEach(() => {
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

describe('ChatView agent panel Make default agent', () => {
  it('shows the button with its help for an active non-default agent', async () => {
    await renderChat();
    await openPanel('@bolt');
    expect(makeDefault()).toBeInTheDocument();
    expect(makeDefault()).toHaveAccessibleDescription(HELP);
    expect(makeDefault()?.closest('.danger-zone')).toBeNull();
  });

  it('says the default agent is the default instead of offering the button', async () => {
    await renderChat();
    await openPanel('@atlas');
    expect(makeDefault()).not.toBeInTheDocument();
    expect(screen.getByText('This is your default agent.')).toBeInTheDocument();
  });

  it('offers neither to an archived agent', async () => {
    await renderChat();
    await openPanel('@crux');
    expect(makeDefault()).not.toBeInTheDocument();
    expect(screen.queryByText('This is your default agent.')).not.toBeInTheDocument();
  });

  it('calls the API and lets the old default be archived afterwards', async () => {
    const { api } = await renderChat();
    await openPanel('@bolt');
    await act(async () => {
      fireEvent.click(makeDefault() as HTMLElement);
    });
    expect(api.setDefaultAgent).toHaveBeenCalledWith('A2');
    await waitFor(() => expect(makeDefault()).not.toBeInTheDocument());
    fireEvent.click(rail().getByRole('button', { name: /^@atlas/ }));
    const zone = within(screen.getByRole('region', { name: 'Danger zone' }));
    expect(zone.getByRole('button', { name: 'Archive agent' })).not.toHaveAttribute(
      'aria-disabled',
    );
  });

  it('moves focus to the default note, as a status, after a successful make-default', async () => {
    await renderChat();
    await openPanel('@bolt');
    await act(async () => {
      fireEvent.click(makeDefault() as HTMLElement);
    });
    await waitFor(() => expect(makeDefault()).not.toBeInTheDocument());
    const note = screen.getByText('This is your default agent.');
    expect(note).toHaveAttribute('role', 'status');
    expect(note).toHaveFocus();
  });

  it('does not move focus to the note when the default agent is opened', async () => {
    await renderChat();
    await openPanel('@atlas');
    expect(screen.getByText('This is your default agent.')).not.toHaveFocus();
  });

  it('does not move focus to the note when the panel switches to the default agent', async () => {
    await renderChat();
    await openPanel('@bolt');
    await act(async () => {
      fireEvent.click(rail().getByRole('button', { name: /^@atlas/ }));
    });
    expect(screen.getByText('This is your default agent.')).toBeInTheDocument();
    expect(screen.getByText('This is your default agent.')).not.toHaveFocus();
  });

  it('shows an error and keeps the button when the call fails', async () => {
    const api = fakeApi();
    (api.setDefaultAgent as jest.Mock).mockRejectedValue(
      new ApiError(409, 'conflict', 'agent_archived'),
    );
    await renderChat(api);
    await openPanel('@bolt');
    await act(async () => {
      fireEvent.click(makeDefault() as HTMLElement);
    });
    const zone = within(screen.getByRole('region', { name: 'Danger zone' }));
    expect(await zone.findByRole('alert')).toHaveTextContent('archived');
    expect(makeDefault()).toBeInTheDocument();
  });
});

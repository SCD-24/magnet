import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { ProfileConflictError } from '../agentsApi';
import { ApiError, type Agent, type Api } from '../api';
import { readFixture } from '../test/contractFixtures';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 4 };
const DEFAULT_REASON =
  'This is your default agent. Make another agent the default to archive or delete it.';
const CRUX: Agent = { id: 'A3', handle: 'crux', status: 'archived', version: 5 };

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
    archiveAgent: jest.fn().mockResolvedValue({ ...BOLT, status: 'archived', version: 5 }),
    unarchiveAgent: jest.fn().mockResolvedValue({ ...CRUX, status: 'active', version: 6 }),
    deleteAgentPermanently: jest.fn().mockResolvedValue(undefined),
  } as unknown as Api;
}

/** Keeps the agent lists like the session does, so the rail follows each change. */
function Harness({ api, onUnauthorized }: { api: Api; onUnauthorized: () => void }) {
  const [active, setActive] = useState<Agent[]>([ATLAS, BOLT]);
  const [archived, setArchived] = useState<Agent[]>([CRUX]);
  const place = (agent: Agent): void => {
    const others = (list: Agent[]): Agent[] => list.filter((a) => a.id !== agent.id);
    if (agent.status === 'archived') {
      setActive(others);
      setArchived((list) => [...others(list), agent]);
    } else {
      setArchived(others);
      setActive((list) => [...others(list), agent]);
    }
  };
  const remove = (id: string): void => {
    setActive((list) => list.filter((a) => a.id !== id));
    setArchived((list) => list.filter((a) => a.id !== id));
  };
  return (
    <ChatView
      agents={active}
      archivedAgents={archived}
      defaultAgentId="A1"
      onAgentPlaced={place}
      onAgentRemoved={remove}
      api={api}
      stream={() => () => undefined}
      newId={() => 'ID'}
      stepUp={jest.fn()}
      onUnauthorized={onUnauthorized}
      storageScope="ann"
    />
  );
}

async function renderChat(api = fakeApi()) {
  const onUnauthorized = jest.fn();
  await act(async () => {
    render(<Harness api={api} onUnauthorized={onUnauthorized} />);
  });
  return { api, onUnauthorized };
}

const rail = () => within(screen.getByRole('navigation', { name: 'Agents' }));
const row = (name: string) => rail().getByRole('button', { name: new RegExp(`^${name}`) });
const item = (name: string) => screen.getByRole('menuitem', { name });

function openMenu(rowName: string): void {
  fireEvent.contextMenu(row(rowName));
}

async function choose(rowName: string, itemName: string): Promise<void> {
  openMenu(rowName);
  await act(async () => {
    fireEvent.click(item(itemName));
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

describe('ChatView archived agents in the rail', () => {
  it('lists archived agents under ARCHIVED, apart from the active ones', async () => {
    await renderChat();
    const group = within(rail().getByRole('list', { name: 'Archived agents' }));
    expect(group.getByRole('button', { name: /@crux/ })).toBeInTheDocument();
    expect(rail().getByText('ARCHIVED')).toBeInTheDocument();
    expect(within(rail().getAllByRole('list')[0]).queryByText('@crux')).not.toBeInTheDocument();
  });

  it('opens an archived agent with the composer off and the reason shown', async () => {
    await renderChat();
    fireEvent.click(
      within(rail().getByRole('list', { name: 'Archived agents' })).getByRole('button'),
    );
    const box = screen.getByRole('textbox', { name: 'Message' });
    expect(box).toBeDisabled();
    expect(box).toHaveAttribute('placeholder', '@crux is archived. Unarchive to send messages.');
  });
});

describe('ChatView agent menu lifecycle', () => {
  it('offers Archive on an active agent and Delete only once it is archived', async () => {
    await renderChat();
    openMenu('@bolt');
    expect(item('Archive agent')).not.toHaveAttribute('aria-disabled');
    const del = item('Delete permanently…');
    expect(del).toHaveAttribute('aria-disabled', 'true');
    expect(del).toHaveAccessibleDescription('Archive this agent first.');
  });

  it('offers Unarchive and an enabled Delete on an archived agent, and no Archive', async () => {
    await renderChat();
    openMenu('@crux');
    expect(item('Unarchive agent')).not.toHaveAttribute('aria-disabled');
    expect(screen.queryByRole('menuitem', { name: 'Archive agent' })).not.toBeInTheDocument();
    expect(item('Delete permanently…')).not.toHaveAttribute('aria-disabled');
  });

  it('archives through the menu and moves the row under ARCHIVED', async () => {
    const { api } = await renderChat();
    await choose('@bolt', 'Archive agent');
    expect(api.archiveAgent).toHaveBeenCalledWith('A2', 4);
    await waitFor(() =>
      expect(
        within(rail().getByRole('list', { name: 'Archived agents' })).getByText('@bolt'),
      ).toBeInTheDocument(),
    );
  });

  it('unarchives an archived agent through its menu', async () => {
    const { api } = await renderChat();
    await choose('@crux', 'Unarchive agent');
    expect(api.unarchiveAgent).toHaveBeenCalledWith('A3', 5);
    await waitFor(() => expect(rail().queryByText('ARCHIVED')).not.toBeInTheDocument());
    expect(row('@crux')).toBeInTheDocument();
  });

  it('turns both lifecycle entries off for the first agent, with the reason', async () => {
    const { api } = await renderChat();
    openMenu('@atlas');
    expect(item('Archive agent')).toHaveAttribute('aria-disabled', 'true');
    expect(item('Archive agent')).toHaveAccessibleDescription(DEFAULT_REASON);
    expect(item('Delete permanently…')).toHaveAttribute('aria-disabled', 'true');
    expect(item('Delete permanently…')).toHaveAccessibleDescription(DEFAULT_REASON);
    fireEvent.click(item('Archive agent'));
    expect(api.archiveAgent).not.toHaveBeenCalled();
  });

  it('shows no lifecycle entries without the session callbacks', async () => {
    await act(async () => {
      render(
        <ChatView
          agents={[ATLAS, BOLT]}
          api={fakeApi()}
          stream={() => () => undefined}
          newId={() => 'ID'}
          stepUp={jest.fn()}
          onUnauthorized={jest.fn()}
          storageScope="ann"
        />,
      );
    });
    openMenu('@bolt');
    expect(screen.queryByRole('menuitem', { name: 'Archive agent' })).not.toBeInTheDocument();
  });

  it('refreshes the agent and says so when the archive hits a stale version', async () => {
    const api = fakeApi();
    (api.archiveAgent as jest.Mock).mockRejectedValue(
      new ProfileConflictError({ ...BOLT, version: 9 }),
    );
    await renderChat(api);
    fireEvent.click(row('@bolt'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Agent details', expanded: false }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Archive agent' }));
    });
    const zone = within(screen.getByRole('region', { name: 'Danger zone' }));
    expect(await zone.findByRole('alert')).toHaveTextContent('changed elsewhere');
  });

  it('hands a lapsed session to onUnauthorized', async () => {
    const api = fakeApi();
    (api.archiveAgent as jest.Mock).mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = await renderChat(api);
    await choose('@bolt', 'Archive agent');
    expect(onUnauthorized).toHaveBeenCalled();
  });
});

describe('ChatView permanent delete', () => {
  const typeAndConfirm = async (typed: string): Promise<void> => {
    fireEvent.change(screen.getByLabelText(/Type/), { target: { value: typed } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete agent' }));
    });
  };

  it('keeps Delete off until the handle is typed, then deletes and opens the first agent', async () => {
    const { api } = await renderChat();
    fireEvent.click(
      within(rail().getByRole('list', { name: 'Archived agents' })).getByRole('button'),
    );
    expect(screen.getByLabelText('Conversation with @crux')).toBeInTheDocument();
    fireEvent.contextMenu(row('@crux'));
    fireEvent.click(item('Delete permanently…'));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Delete agent' })).toBeDisabled();
    expect(api.deleteAgentPermanently).not.toHaveBeenCalled();
    await typeAndConfirm('@crux');
    expect(api.deleteAgentPermanently).toHaveBeenCalledWith('A3');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(rail().queryByText('ARCHIVED')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Conversation with @atlas')).toBeInTheDocument();
  });

  it.each([
    ['403', new ApiError(403, 'unknown'), 'Could not delete the agent'],
    ['a network failure', new TypeError('Failed to fetch'), 'Could not delete the agent'],
  ])('shows %s in the dialog and keeps the agent', async (_name, failure, text) => {
    const api = fakeApi();
    (api.deleteAgentPermanently as jest.Mock).mockRejectedValue(failure);
    await renderChat(api);
    fireEvent.contextMenu(row('@crux'));
    fireEvent.click(item('Delete permanently…'));
    await typeAndConfirm('@crux');
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(row('@crux')).toBeInTheDocument();
  });

  it('closes on Escape and on Cancel without deleting', () => {
    const api = fakeApi();
    return renderChat(api).then(() => {
      fireEvent.contextMenu(row('@crux'));
      fireEvent.click(item('Delete permanently…'));
      fireEvent.change(screen.getByLabelText(/Type/), { target: { value: '@crux' } });
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      fireEvent.contextMenu(row('@crux'));
      fireEvent.click(item('Delete permanently…'));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(api.deleteAgentPermanently).not.toHaveBeenCalled();
      expect(row('@crux')).toBeInTheDocument();
    });
  });

  it('does not enable Delete for a handle with a trailing space or another case', async () => {
    const { api } = await renderChat();
    fireEvent.contextMenu(row('@crux'));
    fireEvent.click(item('Delete permanently…'));
    const submit = screen.getByRole('button', { name: 'Delete agent' });
    fireEvent.change(screen.getByLabelText(/Type/), { target: { value: '@crux ' } });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Type/), { target: { value: '@CRUX' } });
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(api.deleteAgentPermanently).not.toHaveBeenCalled();
  });

  it('sends one delete request for a double click', async () => {
    const api = fakeApi();
    (api.deleteAgentPermanently as jest.Mock).mockReturnValue(new Promise(() => undefined));
    await renderChat(api);
    fireEvent.contextMenu(row('@crux'));
    fireEvent.click(item('Delete permanently…'));
    fireEvent.change(screen.getByLabelText(/Type/), { target: { value: '@crux' } });
    const submit = screen.getByRole('button', { name: 'Delete agent' });
    await act(async () => {
      fireEvent.click(submit);
      fireEvent.click(submit);
    });
    expect(api.deleteAgentPermanently).toHaveBeenCalledTimes(1);
  });

  it('shows a 409 in the dialog and keeps the agent', async () => {
    const api = fakeApi();
    (api.deleteAgentPermanently as jest.Mock).mockRejectedValue(
      new ApiError(409, 'conflict', 'not_archived'),
    );
    await renderChat(api);
    fireEvent.contextMenu(row('@crux'));
    fireEvent.click(item('Delete permanently…'));
    await typeAndConfirm('@crux');
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer archived');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(row('@crux')).toBeInTheDocument();
  });
});

describe('ChatView agent panel Danger zone', () => {
  async function openPanel(rowName: string): Promise<void> {
    await choose(rowName, 'Open details');
  }

  it('archives from the panel and offers Unarchive and Delete afterwards', async () => {
    const { api } = await renderChat();
    await openPanel('@bolt');
    const zone = within(screen.getByRole('region', { name: 'Danger zone' }));
    expect(zone.getByRole('button', { name: 'Delete permanently…' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await act(async () => {
      fireEvent.click(zone.getByRole('button', { name: 'Archive agent' }));
    });
    expect(api.archiveAgent).toHaveBeenCalledWith('A2', 4);
    const after = within(await screen.findByRole('region', { name: 'Danger zone' }));
    await waitFor(() =>
      expect(after.getByRole('button', { name: 'Unarchive agent' })).toBeInTheDocument(),
    );
    expect(after.getByRole('button', { name: 'Delete permanently…' })).not.toHaveAttribute(
      'aria-disabled',
    );
  });

  it('explains why the first agent cannot be archived or deleted', async () => {
    await renderChat();
    await openPanel('@atlas');
    const zone = within(screen.getByRole('region', { name: 'Danger zone' }));
    const archive = zone.getByRole('button', { name: 'Archive agent' });
    expect(archive).toHaveAttribute('aria-disabled', 'true');
    const remove = zone.getByRole('button', { name: 'Delete permanently…' });
    expect(archive).toHaveAccessibleDescription(DEFAULT_REASON);
    expect(remove).toHaveAttribute('aria-disabled', 'true');
    expect(remove).toHaveAccessibleDescription(DEFAULT_REASON);
    expect(zone.getAllByText(DEFAULT_REASON).length).toBeGreaterThan(0);
  });

  it('returns focus to the Delete button when the dialog closes', async () => {
    await renderChat();
    await openPanel('@crux');
    const zone = within(screen.getByRole('region', { name: 'Danger zone' }));
    const remove = zone.getByRole('button', { name: 'Delete permanently…' });
    expect(remove).not.toHaveAttribute('aria-disabled');
    remove.focus();
    fireEvent.click(remove);
    const dialog = screen.getByRole('dialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(remove).toHaveFocus();
  });
});

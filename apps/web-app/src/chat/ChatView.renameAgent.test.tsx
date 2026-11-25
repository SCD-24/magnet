import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { ApiError, type Agent, type Api } from '../api';
import { readFixture } from '../test/contractFixtures';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };
const OLD: Agent = { id: 'A3', handle: 'cobalt', status: 'archived', version: 3 };

function fakeApi(renameAgentHandle: jest.Mock): Api {
  return {
    renameAgentHandle,
    listModels: jest.fn().mockResolvedValue(readFixture('list-models.ok.json')),
    getThreadEvents: jest.fn().mockResolvedValue({ events: [], nextAfter: null }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    listAllRoutines: jest.fn().mockResolvedValue([]),
    listRooms: jest.fn().mockResolvedValue({ rooms: [] }),
  } as unknown as Api;
}

function Host(props: { api: Api; onUnauthorized: () => void }) {
  const [agents, setAgents] = useState([ATLAS, BOLT]);
  const place = (agent: Agent): void =>
    setAgents((list) => list.map((a) => (a.id === agent.id ? agent : a)));
  return (
    <ChatView
      agents={agents}
      archivedAgents={[OLD]}
      api={props.api}
      stream={() => () => undefined}
      newId={() => 'ID'}
      stepUp={jest.fn()}
      onUnauthorized={props.onUnauthorized}
      onAgentPlaced={place}
      onAgentRemoved={jest.fn()}
      storageScope="ann"
    />
  );
}

async function setup(renameAgentHandle: jest.Mock) {
  const onUnauthorized = jest.fn();
  await act(async () => {
    render(<Host api={fakeApi(renameAgentHandle)} onUnauthorized={onUnauthorized} />);
  });
  return { onUnauthorized };
}

const rail = () => within(screen.getByRole('navigation', { name: 'Agents' }));
const row = (name: string | RegExp) => rail().getByRole('button', { name });

async function openRename(rowName: string): Promise<void> {
  fireEvent.contextMenu(row(rowName));
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
  });
}

function typeAndSave(value: string): void {
  fireEvent.change(screen.getByLabelText('Handle'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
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

describe('ChatView rename agent', () => {
  it('updates the rail row and the open header at once and returns focus to the row', async () => {
    const rename = jest.fn().mockResolvedValue({ ...ATLAS, handle: 'atlas2', version: 4 });
    await setup(rename);
    await openRename('@atlas');
    typeAndSave('atlas2');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(rename).toHaveBeenCalledWith('A1', 'atlas2');
    expect(row('@atlas2')).toBeInTheDocument();
    expect(rail().queryByRole('button', { name: '@atlas' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '@atlas2' })).toBeInTheDocument();
    await waitFor(() => expect(row('@atlas2')).toHaveFocus());
  });

  it('keeps the dialog open with the taken handle announced and the rail unchanged', async () => {
    await setup(jest.fn().mockRejectedValue(new ApiError(409, 'conflict', 'handle_taken')));
    await openRename('@atlas');
    typeAndSave('bolt');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('@bolt is taken'));
    expect(row('@atlas')).toBeInTheDocument();
  });

  it('signs out on 401', async () => {
    const { onUnauthorized } = await setup(
      jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized')),
    );
    await openRename('@atlas');
    typeAndSave('atlas2');
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });

  it('offers no Rename… for an archived agent', async () => {
    await setup(jest.fn());
    fireEvent.contextMenu(row(/@cobalt/));
    expect(screen.queryByRole('menuitem', { name: 'Rename…' })).not.toBeInTheDocument();
  });
});

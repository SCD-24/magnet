import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import type { Agent, Api } from '../api';
import { RoomDialogs, useRoomsControl } from './roomsControl';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 1 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 1 };
const noop = (): void => undefined;

const LAUNCH: Room = {
  id: 'r1',
  title: 'Launch',
  lead_agent_id: null,
  archived_at: null,
  version: 1,
  created_at: '2025-01-02T03:04:05.000Z',
};

interface HarnessProps {
  api: Api;
  agents: Agent[];
  onNewAgent?: () => void;
  onNewAgentThen?: (onCreated: (agent: Agent) => void) => void;
}

function Harness({ api, agents: first, onNewAgent, onNewAgentThen }: HarnessProps) {
  // Like the session: an agent made by New agent joins the list.
  const [agents, setAgents] = useState(first);
  const then = onNewAgentThen && {
    onNewAgentThen: (onCreated: (agent: Agent) => void) =>
      onNewAgentThen((agent) => {
        setAgents((list) => [...list, agent]);
        onCreated(agent);
      }),
  };
  const props = { agents, api, onUnauthorized: noop, onNewAgent, ...then };
  const rooms = useRoomsControl(props, undefined, noop);
  return (
    <>
      <button type="button" onClick={rooms.control.onNewRoom}>
        Open
      </button>
      {rooms.control.list.loaded && <p>rooms loaded</p>}
      <RoomDialogs {...props} {...rooms} />
    </>
  );
}

async function openDialog(
  agents: Agent[],
  rooms: Room[],
  onNewAgent?: () => void,
  listRooms: Api['listRooms'] = async () => ({ rooms, nextPageToken: '' }),
  /** False when the list never reports loaded (still loading, or the load failed). */
  loads = true,
) {
  const list = jest.fn(listRooms);
  const api = { listRooms: list } as unknown as Api;
  render(<Harness api={api} agents={agents} onNewAgent={onNewAgent} />);
  // The Harness shows the list's own `loaded` flag; wait for that signal, not for a timer.
  if (loads) await screen.findByText('rooms loaded');
  else await waitFor(() => expect(list).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
}

describe('New room preset and one-agent hint', () => {
  it('prefills Team with the agents for 2+ agents and no room', async () => {
    await openDialog([ATLAS, BOLT], []);
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Team');
    expect(screen.getByRole('checkbox', { name: '@atlas' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '@bolt' })).toBeChecked();
  });

  it('opens empty once the user has a room', async () => {
    await openDialog([ATLAS, BOLT], [LAUNCH]);
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('checkbox', { name: '@atlas' })).not.toBeChecked();
  });

  it('passes New agent to the dialog for a user with one agent', async () => {
    const onNewAgent = jest.fn();
    await openDialog([ATLAS], [], onNewAgent);
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }));
    expect(onNewAgent).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens empty while the rooms list is still loading', async () => {
    await openDialog([ATLAS, BOLT], [], undefined, () => new Promise<never>(noop), false);
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('checkbox', { name: '@atlas' })).not.toBeChecked();
  });

  it('opens empty after the rooms list failed to load', async () => {
    await openDialog(
      [ATLAS, BOLT],
      [],
      undefined,
      () => Promise.reject(new Error('offline')),
      false,
    );
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('checkbox', { name: '@atlas' })).not.toBeChecked();
  });
});

describe('New agent from the New room dialog', () => {
  const CREATED: Agent = { id: 'A9', handle: 'reviewer', status: 'active', version: 1 };

  /** Renders with one agent and no room; the agent the New agent flow makes is handed over on demand. */
  async function openOneAgent() {
    let handOver: ((agent: Agent) => void) | undefined;
    const onNewAgentThen = jest.fn((onCreated: (agent: Agent) => void) => {
      handOver = onCreated;
    });
    const api = { listRooms: async () => ({ rooms: [], nextPageToken: '' }) } as unknown as Api;
    const view = render(<Harness api={api} agents={[ATLAS]} onNewAgentThen={onNewAgentThen} />);
    await screen.findByText('rooms loaded');
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    return { onNewAgentThen, view, created: () => handOver?.(CREATED) };
  }

  it('reopens New room with the typed title and the new agent ticked, without selecting the title', async () => {
    const { onNewAgentThen, created } = await openOneAgent();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Launch crew' } });
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }));
    expect(onNewAgentThen).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => created());
    const title = (await screen.findByLabelText('Title')) as HTMLInputElement;
    expect(title.value).toBe('Launch crew');
    expect(screen.getByRole('checkbox', { name: '@atlas' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '@reviewer' })).toBeChecked();
    fireEvent.focus(title);
    expect(title.selectionStart).toBe(title.selectionEnd);
  });

  it('starts the next plain New room from the first-room preset (Team), not from the old draft', async () => {
    const { created } = await openOneAgent();
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Launch crew' } });
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }));
    act(() => created());
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Team');
  });
});

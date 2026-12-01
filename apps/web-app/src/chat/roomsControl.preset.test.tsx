import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
}

function Harness({ api, agents, onNewAgent }: HarnessProps) {
  const [props] = useState(() => ({ agents, api, onUnauthorized: noop, onNewAgent }));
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

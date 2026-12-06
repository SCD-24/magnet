import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import { ApiError, type Agent, type Api } from '../api';
import { RoomRailGroup } from './RoomRailGroup';
import { RoomDialogs, railRooms, useRoomsControl } from './roomsControl';
import type { RailDrawer } from './useRailDrawer';

const ARCHIVED_AT = '2026-01-01T00:00:00Z';

function room(version: number, archived = false): Room {
  return {
    id: 'r1',
    title: 'Launch',
    lead_agent_id: 'a1',
    archived_at: archived ? ARCHIVED_AT : null,
    version,
    created_at: '2025-01-02T03:04:05.000Z',
  };
}

function conflict(fresh: Room): ApiError {
  return new ApiError(409, 'conflict', 'version_conflict', {
    code: 'version_conflict',
    room: fresh,
  });
}

const noop = (): void => undefined;
const PROPS = { agents: [], onUnauthorized: noop };

function Harness({ api }: { api: Api }) {
  const [props] = useState(() => ({ ...PROPS, api }));
  const rooms = useRoomsControl(props, undefined, noop);
  const { control } = rooms;
  return (
    <>
      <RoomRailGroup {...railRooms(control, { open: false } as RailDrawer)} />
      <RoomDialogs {...props} {...rooms} />
    </>
  );
}

function setup(rooms: Room[], updateRoom: jest.Mock) {
  const api = {
    listRooms: async () => ({ rooms, nextPageToken: '' }),
    updateRoom,
  } as unknown as Api;
  render(<Harness api={api} />);
  return screen.findByRole('button', { name: /Launch/ });
}

async function choose(row: HTMLElement, label: string): Promise<void> {
  fireEvent.contextMenu(row);
  fireEvent.click(await screen.findByRole('menuitem', { name: label }));
}

describe('first-room hint in the rail', () => {
  const agent = (id: string, handle: string): Agent => ({
    id,
    handle,
    status: 'active',
    version: 1,
  });

  function HintHarness({ api, agents }: { api: Api; agents: Agent[] }) {
    const [props] = useState(() => ({ agents, api, onUnauthorized: noop }));
    const rooms = useRoomsControl(props, undefined, noop);
    const rail = railRooms(rooms.control, { open: false } as RailDrawer, agents);
    return (
      <>
        <RoomRailGroup {...rail} />
        <RoomDialogs {...props} {...rooms} />
      </>
    );
  }

  const two = [agent('a1', 'atlas'), agent('a2', 'bolt')];
  const mount = (agents: Agent[], rooms: Room[]) => {
    const api = { listRooms: async () => ({ rooms, nextPageToken: '' }) } as unknown as Api;
    render(<HintHarness api={api} agents={agents} />);
  };
  const HINT = 'Put your agents in one room so they can work together.';

  it('opens the prefilled dialog from the hint button', async () => {
    mount(two, []);
    fireEvent.click(await screen.findByRole('button', { name: 'New room with all agents' }));
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Team');
    expect(screen.getByRole('checkbox', { name: '@bolt' })).toBeChecked();
  });

  it('hands the same label to a conversation card as to the rail', async () => {
    const api = { listRooms: async () => ({ rooms: [], nextPageToken: '' }) } as unknown as Api;
    const seen: Array<string | undefined> = [];
    function Probe() {
      const [props] = useState(() => ({ agents: two, api, onUnauthorized: noop }));
      const rooms = useRoomsControl(props, undefined, noop);
      seen.push(rooms.roomHint?.label);
      return null;
    }
    render(<Probe />);
    expect(seen[0]).toBeUndefined();
    await waitFor(() => expect(seen.at(-1)).toBe('New room with all agents'));
  });

  it('is absent with one agent, and once a room exists', async () => {
    mount([two[0]], []);
    await screen.findByRole('button', { name: /New room/ });
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('is absent while the rooms have not loaded, and for a user with a room', async () => {
    mount(two, [room(1)]);
    expect(screen.queryByText(HINT)).toBeNull();
    await screen.findByRole('button', { name: /Launch/ });
    expect(screen.queryByText(HINT)).toBeNull();
  });
});

describe('room archive toggle', () => {
  it('reports and announces a refused archive', async () => {
    const updateRoom = jest.fn().mockRejectedValue(new ApiError(500, 'unknown'));
    const row = await setup([room(1)], updateRoom);
    await choose(row, 'Archive room');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not archive the room. Try again.',
    );
    expect(updateRoom).toHaveBeenCalledWith('r1', 1, { archived: true });
  });

  it('reports a refused unarchive', async () => {
    const updateRoom = jest.fn().mockRejectedValue(new ApiError(500, 'unknown'));
    const row = await setup([room(1, true)], updateRoom);
    await choose(row, 'Unarchive room');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not unarchive the room. Try again.',
    );
    expect(updateRoom).toHaveBeenCalledWith('r1', 1, { archived: false });
  });

  it('replaces the room on a 409 so the next click sends the current version', async () => {
    const updateRoom = jest
      .fn()
      .mockRejectedValueOnce(conflict(room(5)))
      .mockResolvedValueOnce(room(6, true));
    const row = await setup([room(1)], updateRoom);
    await choose(row, 'Archive room');
    expect((await screen.findByRole('alert')).textContent).toMatch(/changed elsewhere/);
    await choose(screen.getByRole('button', { name: /Launch/ }), 'Archive room');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(updateRoom).toHaveBeenLastCalledWith('r1', 5, { archived: true });
    expect(await screen.findByText('Archived')).toBeTruthy();
  });
});

describe('room rename', () => {
  const nameInput = (): HTMLElement => screen.getByLabelText('Room name');

  it('renames the room in the rail, closes the dialog and returns focus to the row', async () => {
    const updateRoom = jest.fn().mockResolvedValue({ ...room(2), title: 'Launch plan' });
    const row = await setup([room(1)], updateRoom);
    await choose(row, 'Rename room…');
    fireEvent.change(nameInput(), { target: { value: 'Launch plan' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const renamed = await screen.findByRole('button', { name: /Launch plan/ });
    expect(updateRoom).toHaveBeenCalledWith('r1', 1, { title: 'Launch plan' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(renamed).toHaveFocus());
  });

  it('returns focus to the row when Escape closes the dialog', async () => {
    const row = await setup([room(1)], jest.fn());
    await choose(row, 'Rename room…');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByLabelText('Room name')).toBeNull());
    await waitFor(() => expect(screen.getByRole('button', { name: /Launch/ })).toHaveFocus());
  });

  it('on a 409 shows the fresh title in the rail, keeps the typed one and saves against the new version', async () => {
    const updateRoom = jest
      .fn()
      .mockRejectedValueOnce(conflict({ ...room(5), title: 'Launch (edited)' }))
      .mockResolvedValueOnce({ ...room(6), title: 'Launch plan' });
    const row = await setup([room(1)], updateRoom);
    await choose(row, 'Rename room…');
    fireEvent.change(nameInput(), { target: { value: 'Launch plan' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Save again/)).toBeTruthy();
    expect(screen.getByText('Launch (edited)')).toBeTruthy();
    expect(nameInput()).toHaveValue('Launch plan');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByLabelText('Room name')).toBeNull());
    expect(updateRoom).toHaveBeenLastCalledWith('r1', 5, { title: 'Launch plan' });
  });
});

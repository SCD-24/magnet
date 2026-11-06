import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import { ApiError, type Api } from '../api';
import { RoomRailGroup } from './RoomRailGroup';
import { railRooms, useRoomsControl } from './roomsControl';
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
  const { control } = useRoomsControl(props, undefined, noop);
  return <RoomRailGroup {...railRooms(control, { open: false } as RailDrawer)} />;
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

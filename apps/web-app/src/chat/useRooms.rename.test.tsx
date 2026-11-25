import { renderHook, waitFor } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import type { Api } from '../api';
import type { RoomDetail } from '../roomsApi';
import { useRoomMembers } from './useRooms';

const ROOM: Room = {
  id: 'r1',
  title: 'Launch',
  lead_agent_id: null,
  archived_at: null,
  version: 1,
  created_at: '2025-01-02T03:04:05.000Z',
};
const DETAIL: RoomDetail = { ...ROOM, members: [] };

describe('useRoomMembers after a rename', () => {
  it('takes the title and newer version of the listed room, so a later lead change is not stale', async () => {
    const api = { getRoom: jest.fn().mockResolvedValue(DETAIL) } as unknown as Api;
    const noop = (): void => undefined;
    const { result, rerender } = renderHook(
      ({ room }) => useRoomMembers(api, room.id, noop, room),
      { initialProps: { room: ROOM } },
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    rerender({ room: { ...ROOM, title: 'Launch plan', version: 2 } });
    await waitFor(() => expect(result.current.detail?.title).toBe('Launch plan'));
    expect(result.current.detail?.version).toBe(2);
    rerender({ room: { ...ROOM, title: 'Older', version: 1 } });
    expect(result.current.detail?.title).toBe('Launch plan');
  });

  it('takes every field of a newer listed room and keeps the members', async () => {
    const members = [
      { room_id: 'r1', agent_id: 'a1', wake: 'mention', joined_at: ROOM.created_at },
    ];
    const api = {
      getRoom: jest.fn().mockResolvedValue({ ...DETAIL, members }),
    } as unknown as Api;
    const noop = (): void => undefined;
    const { result, rerender } = renderHook(
      ({ room }) => useRoomMembers(api, room.id, noop, room),
      { initialProps: { room: ROOM } },
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const fresh: Room = {
      ...ROOM,
      title: 'Launch plan',
      lead_agent_id: 'a1',
      archived_at: '2025-02-03T04:05:06.000Z',
      version: 3,
    };
    rerender({ room: fresh });
    await waitFor(() => expect(result.current.detail?.version).toBe(3));
    expect(result.current.detail).toEqual({ ...fresh, members });
  });
});

import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import type { Room } from '@magnet/api-contract';
import { isUnauthorized, type Api } from '../api';
import type { RoomDetail } from '../roomsApi';

export interface RoomList {
  rooms: Room[];
  loaded: boolean;
  add: (room: Room) => void;
  replace: (room: Room) => void;
  remove: (roomId: string) => void;
}

export async function loadAll(api: Pick<Api, 'listRooms'>): Promise<Room[]> {
  const rooms: Room[] = [];
  let pageToken: string | undefined;
  do {
    const page = await api.listRooms({ includeArchived: true, pageToken });
    rooms.push(...page.rooms);
    pageToken = page.nextPageToken || undefined;
  } while (pageToken);
  return rooms;
}

export function useRooms(api: Api, onUnauthorized: () => void): RoomList {
  const [rooms, setRooms] = useState<Room[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let active = true;
    Promise.resolve()
      .then(() => loadAll(api))
      .then((fetched) => {
        if (!active) return;
        setRooms((current) => merge(fetched, current));
        setLoaded(true);
      })
      .catch((error: unknown) => {
        if (active && isUnauthorized(error)) onUnauthorized();
      });
    return () => {
      active = false;
    };
  }, [api, onUnauthorized]);
  return { rooms, loaded, ...useUpdaters(setRooms) };
}

function useUpdaters(setRooms: Dispatch<SetStateAction<Room[]>>) {
  const add = useCallback((room: Room) => setRooms((cur) => merge(cur, [room])), [setRooms]);
  const replace = useCallback(
    (room: Room) => setRooms((cur) => cur.map((r) => (r.id === room.id ? room : r))),
    [setRooms],
  );
  const remove = useCallback(
    (roomId: string) => setRooms((cur) => cur.filter((r) => r.id !== roomId)),
    [setRooms],
  );
  return { add, replace, remove };
}

function merge(base: Room[], extra: Room[]): Room[] {
  const ids = new Set(base.map((room) => room.id));
  return [...extra.filter((room) => !ids.has(room.id)), ...base];
}

export interface RoomMembers {
  status: 'loading' | 'ready' | 'error';
  detail: RoomDetail | null;
  retry: () => void;
  setDetail: (next: RoomDetail | ((current: RoomDetail) => RoomDetail)) => void;
  refresh: () => void;
}

type MembersState = Pick<RoomMembers, 'status' | 'detail'>;

function useLoadRoom(
  api: Api,
  roomId: string,
  onUnauthorized: () => void,
  attempt: number,
  setState: (state: MembersState) => void,
): void {
  useEffect(() => {
    let active = true;
    Promise.resolve()
      .then(() => api.getRoom(roomId))
      .then((detail) => {
        if (active) setState({ status: 'ready', detail });
      })
      .catch((error: unknown) => {
        if (!active) return;
        if (isUnauthorized(error)) onUnauthorized();
        else setState({ status: 'error', detail: null });
      });
    return () => {
      active = false;
    };
  }, [api, roomId, onUnauthorized, attempt, setState]);
}

export function useRoomMembers(
  api: Api,
  roomId: string,
  onUnauthorized: () => void,
  listed?: Room,
): RoomMembers {
  const [state, setState] = useState<MembersState>({ status: 'loading', detail: null });
  const [attempt, setAttempt] = useState(0);
  useLoadRoom(api, roomId, onUnauthorized, attempt, setState);
  useListedRoom(listed, setState);
  const retry = useCallback(() => {
    setState({ status: 'loading', detail: null });
    setAttempt((n) => n + 1);
  }, []);
  return { ...state, retry, ...useDetailUpdates(api, roomId, onUnauthorized, setState) };
}

function useListedRoom(
  listed: Room | undefined,
  setState: Dispatch<SetStateAction<MembersState>>,
): void {
  useEffect(() => {
    if (!listed) return;
    setState((cur) => {
      if (!cur.detail || cur.detail.version >= listed.version) return cur;
      return { ...cur, detail: { ...listed, members: cur.detail.members } };
    });
  }, [listed, setState]);
}

function useDetailUpdates(
  api: Api,
  roomId: string,
  onUnauthorized: () => void,
  setState: Dispatch<SetStateAction<MembersState>>,
) {
  const setDetail = useCallback(
    (next: RoomDetail | ((current: RoomDetail) => RoomDetail)) =>
      setState((cur) => {
        if (!cur.detail) return cur;
        return { ...cur, detail: typeof next === 'function' ? next(cur.detail) : next };
      }),
    [setState],
  );
  const refresh = useCallback(() => {
    Promise.resolve()
      .then(() => api.getRoom(roomId))
      .then((detail) => setState((cur) => (cur.status === 'ready' ? { ...cur, detail } : cur)))
      .catch((error: unknown) => {
        if (isUnauthorized(error)) onUnauthorized();
      });
  }, [api, roomId, onUnauthorized, setState]);
  return { setDetail, refresh };
}

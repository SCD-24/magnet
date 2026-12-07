import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import type { Room } from '@magnet/api-contract';
import { isUnauthorized, type Api } from '../api';
import type { RoomDetail } from '../roomsApi';

/** The signed-in user's rooms, archived ones included, and the ways to change the list. */
export interface RoomList {
  rooms: Room[];
  /** True once the first load succeeded; before that, and after a failed load, `rooms` is not known. */
  loaded: boolean;
  /** Adds a freshly created room to the front of the list. */
  add: (room: Room) => void;
  /** Replaces a room (after an archive or lead change). */
  replace: (room: Room) => void;
  /** Drops a room that was deleted. */
  remove: (roomId: string) => void;
}

/** Every room of the user, archived ones included, page by page. */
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

/**
 * Loads the user's rooms once. A failed load leaves the list empty: the rest of the chat works
 * without rooms, and a new room can still be created.
 * @param api - backend client.
 * @param onUnauthorized - called when the session is no longer valid.
 * @returns the rooms and list updaters.
 */
export function useRooms(api: Api, onUnauthorized: () => void): RoomList {
  const [rooms, setRooms] = useState<Room[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let active = true;
    // Promise.resolve().then also turns a missing method (a partial client) into a rejection.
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

/** Rooms in `extra` that are not in `base` first, then `base`. */
function merge(base: Room[], extra: Room[]): Room[] {
  const ids = new Set(base.map((room) => room.id));
  return [...extra.filter((room) => !ids.has(room.id)), ...base];
}

/** Load state of one room's members. */
export interface RoomMembers {
  status: 'loading' | 'ready' | 'error';
  detail: RoomDetail | null;
  retry: () => void;
  /** Replaces the loaded room (an optimistic membership change); a no-op until it has loaded. */
  setDetail: (next: RoomDetail | ((current: RoomDetail) => RoomDetail)) => void;
  /** Refetches the room in place, keeping the current detail on screen and ignoring a failure. */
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

/**
 * Loads one room with its members.
 * @param api - backend client.
 * @param roomId - room to load.
 * @param onUnauthorized - called when the session is no longer valid.
 * @param listed - the room as the list holds it; a newer version (a rename) updates the detail.
 * @returns status, the room detail and a retry.
 */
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
  return { ...state, retry, ...useDetailUpdates(api, roomId, setState) };
}

/**
 * Carries a newer listed room (a rename, or a lead or archive change a 409 revealed) into the
 * loaded detail, members kept, so later PATCHes are made against current data.
 */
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
      .catch(() => undefined);
  }, [api, roomId, setState]);
  return { setDetail, refresh };
}

import { useEffect, useRef, useState } from 'react';
import type { Room, SharedFile } from '@magnet/api-contract';
import { isUnauthorized, type Api } from '../api';
import { loadAll } from '../chat/useRooms';
import { ROOMS_FOLDER } from './folders';

/** The one call that names the room folders. */
export type RoomLister = Pick<Api, 'listRooms'>;

/** Inputs of {@link useRoomTitles}. */
export interface RoomTitlesDeps {
  /** Lists the rooms; without it nothing is loaded. */
  api?: RoomLister;
  files: readonly SharedFile[];
  onUnauthorized: () => void;
}

/**
 * Loads the user's rooms, archived ones included, the first time a file under `rooms/` is listed.
 * The list never waits for it, and a failed load leaves the room folders showing their ids.
 * @param deps - the client, the file list and the unauthorized handler.
 * @returns the rooms, or undefined until they are loaded.
 */
export function useRoomTitles(deps: RoomTitlesDeps): readonly Room[] | undefined {
  const { api, files } = deps;
  const [rooms, setRooms] = useState<readonly Room[]>();
  const [wanted, setWanted] = useState(false);
  const unauthorized = useRef(deps.onUnauthorized);
  unauthorized.current = deps.onUnauthorized;
  if (!wanted && files.some((file) => file.path.startsWith(`${ROOMS_FOLDER}/`))) setWanted(true);
  useEffect(() => {
    if (!wanted || !api) return;
    let active = true;
    // Promise.resolve().then also turns a missing method (a partial client) into a rejection.
    Promise.resolve()
      .then(() => loadAll(api))
      .then((fetched) => {
        if (active) setRooms(fetched);
      })
      .catch((error: unknown) => {
        if (active && isUnauthorized(error)) unauthorized.current();
      });
    return () => {
      active = false;
    };
  }, [api, wanted]);
  return rooms;
}

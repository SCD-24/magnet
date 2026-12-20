import { useEffect, useRef, useState } from 'react';
import type { Room, SharedFile } from '@magnet/api-contract';
import { isUnauthorized, type Api } from '../api';
import { loadAll } from '../chat/useRooms';
import { ROOMS_FOLDER } from './folders';

export type RoomLister = Pick<Api, 'listRooms'>;

export interface RoomTitlesDeps {
  api?: RoomLister;
  files: readonly SharedFile[];
  onUnauthorized: () => void;
}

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

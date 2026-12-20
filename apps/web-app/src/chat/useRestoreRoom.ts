import { useEffect, useRef } from 'react';
import type { Room } from '@magnet/api-contract';
import { ApiError, isUnauthorized, type Api } from '../api';
import type { RoomDetail } from '../roomsApi';
import { clearLastConversation } from './lastConversation';

interface RestoreProps {
  api: Api;
  onUnauthorized: () => void;
  storageScope: string;
}

interface PendingRoom {
  pendingRoomId?: string;
  restoreRoom: (roomId: string) => void;
  showFallback: () => void;
}

function roomCheckFailed(error: unknown, scope: string, onUnauthorized: () => void): void {
  if (isUnauthorized(error)) onUnauthorized();
  if (error instanceof ApiError && error.code === 'not_found') clearLastConversation(scope);
}

function whileActive(
  request: Promise<RoomDetail>,
  onRoom: (room: RoomDetail) => void,
  onError: (error: unknown) => void,
): () => void {
  let active = true;
  request.then(
    (room) => {
      if (active) onRoom(room);
    },
    (error: unknown) => {
      if (active) onError(error);
    },
  );
  return () => {
    active = false;
  };
}

export function useRestoreRoom(
  props: RestoreProps,
  selection: PendingRoom,
  add: (room: Room) => void,
): void {
  const { api, onUnauthorized, storageScope } = props;
  const { pendingRoomId, restoreRoom, showFallback } = selection;
  const request = useRef<Promise<RoomDetail>>(undefined);
  useEffect(() => {
    if (pendingRoomId === undefined) return;
    request.current ??= Promise.resolve().then(() => api.getRoom(pendingRoomId));
    return whileActive(
      request.current,
      (room) => {
        add(room);
        restoreRoom(pendingRoomId);
      },
      (error) => {
        roomCheckFailed(error, storageScope, onUnauthorized);
        showFallback();
      },
    );
  }, [api, pendingRoomId, storageScope, onUnauthorized, add, restoreRoom, showFallback]);
}

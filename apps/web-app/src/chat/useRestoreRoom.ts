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

/** The pending room of the selection and the two ways to settle it. */
interface PendingRoom {
  pendingRoomId?: string;
  restoreRoom: (roomId: string) => void;
  showFallback: () => void;
}

/** Clears the remembered room when the server says it is gone; any other failure keeps it. */
function roomCheckFailed(error: unknown, scope: string, onUnauthorized: () => void): void {
  if (isUnauthorized(error)) onUnauthorized();
  if (error instanceof ApiError && error.code === 'not_found') clearLastConversation(scope);
}

/** Hands the result to the handlers until the returned cleanup runs; a later one is ignored. */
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

/**
 * Asks the server for the remembered room once, independently of the rooms list. Success lists and
 * opens it (archived or not); a failure shows the fallback agent. A result that arrives after the
 * user navigated elsewhere is ignored.
 * @param props - backend, unauthorized handler and whose conversation is remembered.
 * @param selection - the pending room and the ways to settle it.
 * @param add - adds the room to the rooms list.
 */
export function useRestoreRoom(
  props: RestoreProps,
  selection: PendingRoom,
  add: (room: Room) => void,
): void {
  const { api, onUnauthorized, storageScope } = props;
  const { pendingRoomId, restoreRoom, showFallback } = selection;
  // Kept across effect runs, so a re-run listens to the same request instead of asking again.
  const request = useRef<Promise<RoomDetail>>(undefined);
  useEffect(() => {
    if (pendingRoomId === undefined) return;
    // Promise.resolve().then also turns a missing method (a partial client) into a rejection.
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

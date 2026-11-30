import { createPortal } from 'react-dom';
import type { RoutinesApi } from '../../routinesApi';
import { RoutineDialog } from '../../routines/RoutineDialog';
import type { NoticeCard } from './types';

/** The New routine dialog a command opened: for which agent, and where its outcome is noted. */
export interface RoutineRequest {
  agentId: string;
  notify: (card: NoticeCard) => void;
}

/** Props of RoutineDialogHost. */
export interface RoutineDialogHostProps {
  request: RoutineRequest | null;
  api: Pick<RoutinesApi, 'createRoutine' | 'updateRoutine' | 'listAgentRooms'>;
  onUnauthorized: () => void;
  onClose: () => void;
}

function noop(): void {
  // A new routine cannot be stale: there is no list here to refetch.
}

/**
 * The New routine dialog opened by a command, on the body like the panel's own (so the agent
 * panel's Escape sees another modal is open). A saved routine is noted in the command's thread.
 * @param props - the request, the routines client and the close callback.
 * @returns the dialog, or nothing without a request.
 */
export function RoutineDialogHost({
  request,
  api,
  onUnauthorized,
  onClose,
}: RoutineDialogHostProps) {
  if (!request) return null;
  return createPortal(
    <RoutineDialog
      api={api}
      agentId={request.agentId}
      onUnauthorized={onUnauthorized}
      onClose={onClose}
      onSaved={(routine) => {
        request.notify({ title: `Routine ${routine.name} saved` });
        onClose();
      }}
      onStale={noop}
    />,
    document.body,
  );
}

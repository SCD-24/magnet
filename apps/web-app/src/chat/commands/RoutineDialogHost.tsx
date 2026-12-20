import { createPortal } from 'react-dom';
import type { RoutinesApi } from '../../routinesApi';
import { RoutineDialog } from '../../routines/RoutineDialog';
import type { NoticeCard } from './types';

export interface RoutineRequest {
  agentId: string;
  notify: (card: NoticeCard) => void;
}

export interface RoutineDialogHostProps {
  request: RoutineRequest | null;
  api: Pick<RoutinesApi, 'createRoutine' | 'updateRoutine' | 'listAgentRooms'>;
  onUnauthorized: () => void;
  onClose: () => void;
}

function noop(): void {}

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

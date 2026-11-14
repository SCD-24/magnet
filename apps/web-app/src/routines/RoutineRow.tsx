import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { RoutineJson, RoutineRunJson, RoutinesApi } from '../routinesApi';
import { usePatchState } from '../settings/usePatchState';
import { RoutineRuns } from './RoutineRuns';
import { formatNextFire, scheduleText, timezoneLabel } from './scheduleText';
import { Switch } from './Switch';
import type { Outcome, RoutinesModel } from './useRoutines';

/** Props of RoutineRow. */
export interface RoutineRowProps {
  routine: RoutineJson;
  api: Pick<RoutinesApi, 'listRoutineRuns' | 'getDeliveryRoom'>;
  model: Pick<RoutinesModel, 'toggle' | 'remove'> &
    Partial<Pick<RoutinesModel, 'runsKeys' | 'noteRuns'>>;
  onUnauthorized: () => void;
  onOpenThread?: (threadId: string) => void;
  /** Opens the edit dialog for this routine. */
  onEdit: (routine: RoutineJson) => void;
  /** Called after the routine was deleted and its row is gone. */
  onRemoved: () => void;
}

interface RowState {
  busy: boolean;
  note: string;
  confirming: boolean;
  open: boolean;
  /** True once the run history was opened, so it is fetched once and kept. */
  seen: boolean;
}

type Patch = (change: Partial<RowState>) => void;

const CONFLICT_NOTE = 'This routine was changed elsewhere. Showing the latest.';

function toggleNote(outcome: Outcome, name: string): string {
  if (outcome === 'conflict') return CONFLICT_NOTE;
  return outcome === 'failed' ? `Couldn't update ${name}. Try again.` : '';
}

function scheduleLabel(routine: RoutineJson): string {
  if (routine.kind === 'event') return 'Runs on events';
  return routine.cron ? scheduleText(routine.cron) : 'Scheduled';
}

function NextLine({ routine }: { routine: RoutineJson }) {
  if (!routine.enabled) return <span className="routine-next routine-paused">Paused</span>;
  if (!routine.next_fire_at) return null;
  const when = formatNextFire(routine.next_fire_at, routine.timezone);
  return (
    <span className="routine-next">{`Next ${when} (${timezoneLabel(routine.timezone)})`}</span>
  );
}

/** Title of the room a routine posts to; undefined until loaded or when it cannot be. */
function useRoomTitle(api: RoutineRowProps['api'], roomId: string | null): string | undefined {
  const [title, setTitle] = useState<{ id: string; title: string }>();
  useEffect(() => {
    if (roomId === null) return;
    let live = true;
    api.getDeliveryRoom(roomId).then(
      (room) => live && setTitle({ id: roomId, title: room.title }),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [api, roomId]);
  return title?.id === roomId ? title.title : undefined;
}

function DeliveryLine({ routine, api }: { routine: RoutineJson; api: RoutineRowProps['api'] }) {
  const roomId = routine.delivery === 'room' ? routine.delivery_room_id : null;
  const title = useRoomTitle(api, roomId);
  let text = 'Results: chat';
  if (routine.delivery === 'runs') text = 'Results: run history only';
  else if (routine.delivery === 'room') text = title ? `Results: room ${title}` : 'Results: room';
  return <span className="routine-delivery">{text}</span>;
}

/** Row state; focus returns to the Delete button whenever the confirm closes. */
function useRowState() {
  const [state, patch] = usePatchState<RowState>({
    busy: false,
    note: '',
    confirming: false,
    open: false,
    seen: false,
  });
  const deleteRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (wasConfirming.current && !state.confirming) deleteRef.current?.focus();
    wasConfirming.current = state.confirming;
  }, [state.confirming]);
  return { state, patch, deleteRef };
}

function useRowActions({ routine, model, onRemoved }: RoutineRowProps, patch: Patch) {
  const toggle = async (): Promise<void> => {
    patch({ busy: true, note: '' });
    const outcome = await model.toggle(routine);
    patch({ busy: false, note: toggleNote(outcome, routine.name) });
  };
  const remove = async (): Promise<void> => {
    patch({ busy: true, note: '' });
    if ((await model.remove(routine)) === 'ok') return onRemoved();
    patch({ busy: false, confirming: false, note: `Couldn't delete ${routine.name}. Try again.` });
  };
  return { toggle, remove };
}

interface ConfirmProps {
  name: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

function DeleteConfirm({ name, busy, onConfirm, onCancel }: ConfirmProps) {
  const cancelRef: RefObject<HTMLButtonElement | null> = useRef(null);
  useEffect(() => cancelRef.current?.focus(), []);
  return (
    <div role="group" aria-label={`Delete ${name}?`} className="routine-confirm">
      <span className="routine-confirm-text">{`Delete ${name}?`}</span>
      <button type="button" className="button button-sm" disabled={busy} onClick={onConfirm}>
        Delete
      </button>
      <button ref={cancelRef} type="button" className="button button-sm" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}

interface ActionsProps {
  state: RowState;
  patch: Patch;
  panelId: string;
  deleteRef: RefObject<HTMLButtonElement | null>;
  onEdit: () => void;
}

function HistoryButton({ state, patch, panelId }: Omit<ActionsProps, 'deleteRef' | 'onEdit'>) {
  return (
    <button
      type="button"
      className="button button-sm"
      aria-expanded={state.open}
      aria-controls={panelId}
      onClick={() => patch({ open: !state.open, seen: true })}
    >
      Run history
    </button>
  );
}

function RowActions({ state, patch, panelId, deleteRef, onEdit }: ActionsProps) {
  return (
    <div className="routine-actions">
      <button type="button" className="button button-sm" onClick={onEdit}>
        Edit
      </button>
      <HistoryButton state={state} patch={patch} panelId={panelId} />
      <button
        ref={deleteRef}
        type="button"
        className="button button-sm"
        hidden={state.confirming}
        onClick={() => patch({ confirming: true })}
      >
        Delete
      </button>
    </div>
  );
}

interface MainProps {
  routine: RoutineJson;
  api: RoutineRowProps['api'];
  busy: boolean;
  onToggle: () => void;
}

function RowMain({ routine, api, busy, onToggle }: MainProps) {
  return (
    <div className="routine-main">
      <div className="routine-summary">
        <span className="routine-name">{routine.name}</span>
        <span className="routine-schedule">{scheduleLabel(routine)}</span>
        <NextLine routine={routine} />
        <DeliveryLine routine={routine} api={api} />
      </div>
      <Switch
        checked={routine.enabled}
        label={`Enable ${routine.name}`}
        disabled={busy}
        onChange={onToggle}
      />
    </div>
  );
}

interface NotesProps {
  name: string;
  state: RowState;
  patch: Patch;
  onDelete: () => void;
}

function RowNotes({ name, state, patch, onDelete }: NotesProps) {
  return (
    <>
      {state.note && (
        <p className="routine-note" role="alert">
          {state.note}
        </p>
      )}
      {state.confirming && (
        <DeleteConfirm
          name={name}
          busy={state.busy}
          onConfirm={onDelete}
          onCancel={() => patch({ confirming: false })}
        />
      )}
    </>
  );
}

/** Run history props that follow the live stream: the reload key and the task bookkeeping. */
function useLiveRuns({ routine, model }: RoutineRowProps) {
  const { runsKeys, noteRuns } = model;
  const onLoaded = useCallback(
    (loaded: readonly RoutineRunJson[]) => noteRuns?.(routine.id, loaded),
    [noteRuns, routine.id],
  );
  return { onLoaded, runsKey: runsKeys?.[routine.id] };
}

/**
 * One routine: summary, pause/resume switch, run history and delete with an inline confirm.
 * @param props - the routine, its actions and handlers.
 * @returns the list item.
 */
export function RoutineRow(props: RoutineRowProps) {
  const { routine, api, onUnauthorized, onOpenThread, onEdit } = props;
  const { state, patch, deleteRef } = useRowState();
  const { toggle, remove } = useRowActions(props, patch);
  const panelId = `routine-runs-${routine.id}`;
  const runs = { api, routine, onUnauthorized, onOpenThread, ...useLiveRuns(props) };
  return (
    <li className="routine-row" aria-busy={state.busy}>
      <RowMain routine={routine} api={api} busy={state.busy} onToggle={() => void toggle()} />
      <RowActions {...{ state, patch, panelId, deleteRef }} onEdit={() => onEdit(routine)} />
      <RowNotes name={routine.name} state={state} patch={patch} onDelete={() => void remove()} />
      <div id={panelId} hidden={!state.open}>
        {state.seen && <RoutineRuns {...runs} />}
      </div>
    </li>
  );
}

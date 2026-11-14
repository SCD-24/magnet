import type { Room, RoutineDelivery } from '@magnet/api-contract';
import { useEffect, useState } from 'react';
import { ApiError } from '../api';
import { useMounted } from '../useMounted';
import type { RoutineChanges, RoutineJson, RoutinesApi } from '../routinesApi';
import { usePatchState } from '../settings/usePatchState';
import {
  serverFieldErrors,
  validateValues,
  type FieldErrors,
  type RoutineValues,
} from './routineValidation';
import {
  DEFAULT_SCHEDULE,
  browserTimezone,
  buildCron,
  parseCron,
  type Schedule,
} from './schedulePresets';

const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;

/** Banner texts of a save that did not go through. */
export const BANNERS = {
  stale:
    'This routine was changed elsewhere. Close this dialog and open it again to see the latest.',
  limit: "You've reached the limit of 20 routines. Delete one to add another.",
  invalid: 'Some details were not accepted. Check the highlighted fields.',
  failed: "Couldn't save the routine. Try again.",
} as const;

/** Inputs of {@link useRoutineForm}. */
export interface RoutineFormDeps {
  api: Pick<RoutinesApi, 'createRoutine' | 'updateRoutine' | 'listAgentRooms'>;
  agentId: string;
  /** The routine being edited; omit to create one. */
  routine?: RoutineJson;
  onUnauthorized: () => void;
  /** Called with the saved routine. */
  onSaved: (routine: RoutineJson) => void;
  /** Called when a save was rejected because the routine changed elsewhere. */
  onStale: () => void;
}

interface FormState extends RoutineValues {
  /** True once Save was pressed, so errors show live from then on. */
  attempted: boolean;
  submitting: boolean;
  banner: string;
  serverErrors: FieldErrors;
}

/** The form as the dialog renders it. */
export interface RoutineForm extends RoutineValues {
  /** True for an event routine: only name and prompt are editable. */
  eventOnly: boolean;
  editing: boolean;
  /** Cron text of the schedule; '' while its detail is incomplete. */
  cron: string;
  errors: FieldErrors;
  banner: string;
  submitting: boolean;
  setName: (name: string) => void;
  setPrompt: (prompt: string) => void;
  setSchedule: (change: Partial<Schedule>) => void;
  setTimezone: (timezone: string) => void;
  setEnabled: (enabled: boolean) => void;
  setDelivery: (delivery: RoutineDelivery) => void;
  setDeliveryRoom: (roomId: string) => void;
  /** Rooms the agent is in; loaded the first time Room is chosen. */
  rooms: AgentRooms;
  submit: () => void;
}

/** The rooms a routine can post to: not asked yet, loading, loaded or failed. */
export type AgentRooms =
  { phase: 'idle' | 'loading' | 'failed' } | { phase: 'loaded'; rooms: Room[] };

type Patch = (change: Partial<FormState>) => void;

function initialState(routine: RoutineJson | undefined): FormState {
  const base = { attempted: false, submitting: false, banner: '', serverErrors: {} };
  if (!routine) {
    const timezone = browserTimezone();
    const delivery = { delivery: 'chat' as const, deliveryRoomId: '' };
    const values = { name: '', prompt: '', schedule: DEFAULT_SCHEDULE, timezone, enabled: true };
    return { ...base, ...values, ...delivery };
  }
  const schedule = routine.cron ? parseCron(routine.cron) : DEFAULT_SCHEDULE;
  const { name, prompt, timezone, enabled, delivery } = routine;
  const deliveryRoomId = routine.delivery_room_id ?? '';
  return { ...base, name, prompt, schedule, timezone, enabled, delivery, deliveryRoomId };
}

function changesFor(values: RoutineValues, eventOnly: boolean): RoutineChanges {
  const room = values.delivery === 'room' ? values.deliveryRoomId : null;
  const text = {
    name: values.name.trim(),
    prompt: values.prompt.trim(),
    delivery: values.delivery,
    delivery_room_id: room,
  };
  if (eventOnly) return text;
  const { timezone, enabled } = values;
  return { ...text, cron: buildCron(values.schedule), timezone, enabled };
}

function isInvalid(error: ApiError): boolean {
  return error.status === HTTP_BAD_REQUEST || error.status === HTTP_UNPROCESSABLE;
}

/** Applies the outcome of a failed save to the form. */
function onFailed(patch: Patch, deps: RoutineFormDeps) {
  return (error: unknown): void => {
    const none = { submitting: false, serverErrors: {} };
    if (!(error instanceof ApiError)) return patch({ ...none, banner: BANNERS.failed });
    if (error.code === 'unauthorized') return deps.onUnauthorized();
    if (error.status === HTTP_CONFLICT && error.reason === 'version_conflict') {
      deps.onStale();
      return patch({ ...none, banner: BANNERS.stale });
    }
    if (error.status === HTTP_CONFLICT && error.reason === 'routine_limit') {
      return patch({ ...none, banner: BANNERS.limit });
    }
    if (isInvalid(error)) {
      const serverErrors = serverFieldErrors(error.body);
      return patch({ ...none, serverErrors, banner: BANNERS.invalid });
    }
    patch({ ...none, banner: BANNERS.failed });
  };
}

function send(deps: RoutineFormDeps, changes: RoutineChanges): Promise<RoutineJson> {
  const { api, agentId, routine } = deps;
  if (routine) return api.updateRoutine(routine.id, changes, routine.version);
  const { name = '', prompt = '', cron = '', timezone = '', enabled = true } = changes;
  const { delivery = 'chat', delivery_room_id = null } = changes;
  const values = { name, prompt, cron, timezone, enabled, delivery, delivery_room_id };
  return api.createRoutine(agentId, values);
}

function setters(patch: Patch, schedule: Schedule) {
  const edit = (change: Partial<FormState>): void =>
    patch({ ...change, serverErrors: {}, banner: '' });
  return {
    setName: (name: string) => edit({ name }),
    setPrompt: (prompt: string) => edit({ prompt }),
    setSchedule: (change: Partial<Schedule>) => edit({ schedule: { ...schedule, ...change } }),
    setTimezone: (timezone: string) => edit({ timezone }),
    setEnabled: (enabled: boolean) => edit({ enabled }),
    setDelivery: (delivery: RoutineDelivery) => edit({ delivery }),
    setDeliveryRoom: (deliveryRoomId: string) => edit({ deliveryRoomId }),
  };
}

/** Loads the agent's rooms once room delivery is first chosen; a 401 ends the session. */
function useAgentRooms(deps: RoutineFormDeps, wanted: boolean): AgentRooms {
  const [rooms, setRooms] = useState<AgentRooms>({ phase: 'idle' });
  const mounted = useMounted();
  const { api, agentId, onUnauthorized } = deps;
  const start = wanted && rooms.phase === 'idle';
  useEffect(() => {
    if (!start) return;
    setRooms({ phase: 'loading' });
    api.listAgentRooms(agentId).then(
      (loaded) => mounted.current && setRooms({ phase: 'loaded', rooms: loaded }),
      (error: unknown) => {
        if (!mounted.current) return;
        if (error instanceof ApiError && error.code === 'unauthorized') return onUnauthorized();
        setRooms({ phase: 'failed' });
      },
    );
  }, [start, api, agentId, onUnauthorized, mounted]);
  return rooms;
}

/**
 * State and actions of the routine dialog: create a schedule routine or edit an existing one.
 * @param deps - the client, the agent, the routine being edited and the callbacks.
 * @returns the form.
 */
export function useRoutineForm(deps: RoutineFormDeps): RoutineForm {
  const [state, patch] = usePatchState<FormState>(initialState(deps.routine));
  const rooms = useAgentRooms(deps, state.delivery === 'room');
  const eventOnly = deps.routine?.kind === 'event';
  const found = validateValues(state, !eventOnly);
  const errors = state.attempted ? { ...found, ...state.serverErrors } : state.serverErrors;
  const submit = (): void => {
    patch({ attempted: true });
    if (state.submitting || Object.keys(found).length > 0) return;
    patch({ submitting: true, banner: '', serverErrors: {} });
    send(deps, changesFor(state, eventOnly)).then(deps.onSaved, onFailed(patch, deps));
  };
  return {
    ...state,
    eventOnly,
    editing: deps.routine !== undefined,
    cron: buildCron(state.schedule),
    errors,
    rooms,
    submit,
    ...setters(patch, state.schedule),
  };
}

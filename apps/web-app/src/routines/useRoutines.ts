import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import { ApiError, isUnauthorized, type ApiEvent, type ThreadItem } from '../api';
import type { RoutineJson, RoutineRunJson, RoutinesApi } from '../routinesApi';
import type { StreamFactory } from '../stream';
import { usePatchState } from '../settings/usePatchState';

const HTTP_CONFLICT = 409;
const HTTP_NOT_FOUND = 404;
const LOAD_FAILED = "Couldn't load routines.";

/** Load state of the routine list. */
export type Phase = 'loading' | 'ready' | 'error';

/** How a toggle or delete ended: done, rejected as stale (toggle only) or failed. */
export type Outcome = 'ok' | 'conflict' | 'failed';

interface Meta {
  phase: Phase;
  announcement: string;
}

interface Ctx {
  api: RoutinesApi;
  agentId: string;
  setRoutines: Dispatch<SetStateAction<RoutineJson[]>>;
  announce: (text: string) => void;
  onUnauthorized: () => void;
}

/** What useRoutines returns. */
export interface RoutinesModel extends Meta {
  routines: RoutineJson[];
  retry: () => void;
  /** Adds a saved routine (newest first) or replaces the one with the same id. */
  upsert: (routine: RoutineJson) => void;
  /** Fetches the list again, for example after a save was rejected as stale. */
  reload: () => Promise<void>;
  toggle: (routine: RoutineJson) => Promise<Outcome>;
  remove: (routine: RoutineJson) => Promise<Outcome>;
  /** Per routine, a counter that changes when its run history should be fetched again. */
  runsKeys: RunsKeys;
  /** Remembers which routine the tasks of loaded runs belong to, so their completion is seen. */
  noteRuns: (routineId: string, runs: readonly RoutineRunJson[]) => void;
}

type RunsKeys = Record<string, number>;

function statusOf(error: unknown): number {
  return error instanceof ApiError ? error.status : 0;
}

function loadedText(count: number): string {
  if (count === 0) return 'No routines.';
  return `${count} ${count === 1 ? 'routine' : 'routines'} loaded.`;
}

function put(ctx: Ctx, routine: RoutineJson): void {
  ctx.setRoutines((list) => list.map((item) => (item.id === routine.id ? routine : item)));
}

function upsertRoutine(ctx: Ctx, routine: RoutineJson, existing: boolean): void {
  ctx.setRoutines((list) =>
    existing ? list.map((item) => (item.id === routine.id ? routine : item)) : [routine, ...list],
  );
  ctx.announce(`${routine.name} ${existing ? 'saved' : 'created'}`);
}

async function refresh(ctx: Ctx): Promise<void> {
  try {
    const routines = await ctx.api.listAllRoutines(ctx.agentId);
    ctx.setRoutines(routines);
    ctx.announce(loadedText(routines.length));
  } catch (error) {
    if (isUnauthorized(error)) ctx.onUnauthorized();
  }
}

async function toggleRoutine(ctx: Ctx, routine: RoutineJson): Promise<Outcome> {
  const enabled = !routine.enabled;
  put(ctx, { ...routine, enabled });
  try {
    const updated = await ctx.api.setRoutineEnabled(routine.id, enabled, routine.version);
    put(ctx, updated);
    ctx.announce(`${routine.name} ${enabled ? 'resumed' : 'paused'}`);
    return 'ok';
  } catch (error) {
    put(ctx, routine);
    if (isUnauthorized(error)) ctx.onUnauthorized();
    if (statusOf(error) !== HTTP_CONFLICT) return failedToggle(ctx, routine);
    await refresh(ctx);
    ctx.announce(`${routine.name} was changed elsewhere.`);
    return 'conflict';
  }
}

function failedToggle(ctx: Ctx, routine: RoutineJson): Outcome {
  ctx.announce(`Couldn't update ${routine.name}.`);
  return 'failed';
}

async function deleteRow(ctx: Ctx, routine: RoutineJson): Promise<Outcome> {
  try {
    await ctx.api.deleteRoutine(routine.id);
  } catch (error) {
    if (statusOf(error) !== HTTP_NOT_FOUND) {
      if (isUnauthorized(error)) ctx.onUnauthorized();
      ctx.announce(`Couldn't delete ${routine.name}.`);
      return 'failed';
    }
  }
  ctx.setRoutines((list) => list.filter((item) => item.id !== routine.id));
  ctx.announce(`${routine.name} deleted`);
  return 'ok';
}

function useLoad(ctx: Ctx, attempt: number, patch: (change: Partial<Meta>) => void): void {
  const { api, agentId, setRoutines, onUnauthorized } = ctx;
  useEffect(() => {
    let live = true;
    patch({ phase: 'loading' });
    api.listAllRoutines(agentId).then(
      (routines) => {
        if (!live) return;
        setRoutines(routines);
        patch({ phase: 'ready', announcement: loadedText(routines.length) });
      },
      (error: unknown) => {
        if (!live) return;
        if (isUnauthorized(error)) onUnauthorized();
        else patch({ phase: 'error', announcement: LOAD_FAILED });
      },
    );
    return () => {
      live = false;
    };
  }, [api, agentId, attempt, setRoutines, onUnauthorized, patch]);
}

/** Event types after which this agent's routine list (next fire times) has changed. */
const RELOAD_EVENTS = new Set<string>([
  EVENT_TYPES.triggerFired,
  EVENT_TYPES.routineRunSkipped,
  EVENT_TYPES.agentReply,
]);
/** Event types that add a run to a routine's history. */
const NEW_RUN_EVENTS = new Set<string>([EVENT_TYPES.triggerFired, EVENT_TYPES.routineRunSkipped]);
/** Event types that end a task, and so a run. */
const TASK_END_EVENTS = new Set<string>([EVENT_TYPES.taskCompleted, EVENT_TYPES.taskFailed]);

interface Live {
  /** Task id -> routine id, from trigger.fired events and loaded runs. */
  tasks: Map<string, string>;
  known: ReadonlySet<string>;
}

interface LiveActions {
  reload: () => void;
  bump: (routineId: string) => void;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Routes one stream item to the list reload and the per-routine run reloads. */
function onLiveEvent(item: ThreadItem, live: Live, agentId: string, act: LiveActions): void {
  const event = item as Partial<ApiEvent>;
  const type = event.type ?? '';
  const payload = event.payload ?? {};
  const routineId = text(payload.routineId);
  const taskId = text(payload.taskId) ?? text(event.task_id);
  const owner = text(payload.agentId) ?? text(event.agent_id);
  const mine = owner === agentId || (routineId !== undefined && live.known.has(routineId));
  const mapped = taskId === undefined ? undefined : live.tasks.get(taskId);
  if (TASK_END_EVENTS.has(type) && mapped) act.bump(mapped);
  if (!mine || !RELOAD_EVENTS.has(type)) return;
  if (type === EVENT_TYPES.triggerFired && routineId && taskId) live.tasks.set(taskId, routineId);
  act.reload();
  if (NEW_RUN_EVENTS.has(type) && routineId) act.bump(routineId);
}

function noteRunsIn(live: Live): RoutinesModel['noteRuns'] {
  return (routineId, runs) => {
    for (const run of runs) if (run.task_id) live.tasks.set(run.task_id, routineId);
  };
}

function bumpIn(set: Dispatch<SetStateAction<RunsKeys>>): (routineId: string) => void {
  return (id) => set((keys) => ({ ...keys, [id]: (keys[id] ?? 0) + 1 }));
}

function liveActionsOf(
  set: Dispatch<SetStateAction<RunsKeys>>,
  latest: MutableRefObject<Ctx>,
): LiveActions {
  return { bump: bumpIn(set), reload: () => void refresh(latest.current) };
}

/** One stream subscription: reloads the list and bumps run keys; returns those keys. */
function useLive(
  stream: StreamFactory | undefined,
  ctx: Ctx,
  routines: readonly RoutineJson[],
): Pick<RoutinesModel, 'runsKeys' | 'noteRuns'> {
  const [runsKeys, setRunsKeys] = useState<RunsKeys>({});
  const live = useRef<Live>({ tasks: new Map(), known: new Set() });
  const latest = useRef(ctx);
  latest.current = ctx;
  live.current.known = new Set(routines.map((routine) => routine.id));
  const { agentId } = ctx;
  const noteRuns = useMemo(() => noteRunsIn(live.current), []);
  useEffect(() => {
    if (!stream) return undefined;
    const act = liveActionsOf(setRunsKeys, latest);
    return stream({
      onEvent: (item) => onLiveEvent(item, live.current, agentId, act),
      onAuthError: () => undefined,
      onReconnect: act.reload,
    });
  }, [stream, agentId]);
  return { runsKeys, noteRuns };
}

/**
 * Loads the routines of one agent and offers optimistic pause/resume and delete. With a stream
 * it reloads the list and signals run history reloads when the agent's routines fire.
 * @param api - routines client.
 * @param agentId - agent whose routines are shown.
 * @param onUnauthorized - called when the session ended.
 * @param stream - live stream; one subscription is opened for the hook's lifetime.
 * @returns the list state and actions.
 */
export function useRoutines(
  api: RoutinesApi,
  agentId: string,
  onUnauthorized: () => void,
  stream?: StreamFactory,
): RoutinesModel {
  const [routines, setRoutines] = useState<RoutineJson[]>([]);
  const [meta, patch] = usePatchState<Meta>({ phase: 'loading', announcement: '' });
  const [attempt, setAttempt] = useState(0);
  const announce = useCallback((announcement: string) => patch({ announcement }), [patch]);
  const ctx = useMemo<Ctx>(
    () => ({ api, agentId, setRoutines, announce, onUnauthorized }),
    [api, agentId, announce, onUnauthorized],
  );
  useLoad(ctx, attempt, patch);
  const liveState = useLive(stream, ctx, routines);
  const retry = (): void => setAttempt((n) => n + 1);
  return { ...meta, routines, retry, ...liveState, ...actionsOf(ctx, routines) };
}

function actionsOf(
  ctx: Ctx,
  routines: RoutineJson[],
): Pick<RoutinesModel, 'upsert' | 'reload' | 'toggle' | 'remove'> {
  return {
    upsert: (routine) =>
      upsertRoutine(
        ctx,
        routine,
        routines.some((r) => r.id === routine.id),
      ),
    reload: () => refresh(ctx),
    toggle: (routine) => toggleRoutine(ctx, routine),
    remove: (routine) => deleteRow(ctx, routine),
  };
}

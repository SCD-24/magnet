import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { ApiError } from '../api';
import type { RoutineJson, RoutinesApi } from '../routinesApi';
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
}

function statusOf(error: unknown): number {
  return error instanceof ApiError ? error.status : 0;
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'unauthorized';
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
    ctx.setRoutines(await ctx.api.listAllRoutines(ctx.agentId));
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

/**
 * Loads the routines of one agent and offers optimistic pause/resume and delete.
 * @param api - routines client.
 * @param agentId - agent whose routines are shown.
 * @param onUnauthorized - called when the session ended.
 * @returns the list state and actions.
 */
export function useRoutines(
  api: RoutinesApi,
  agentId: string,
  onUnauthorized: () => void,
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
  const retry = (): void => setAttempt((n) => n + 1);
  return { ...meta, routines, retry, ...actionsOf(ctx, routines) };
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

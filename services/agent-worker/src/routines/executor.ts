/**
 * Worker-side execution of the `routines` tool. The Guard only decides (routines@ on
 * internal:routines is worker-executed, no dispatch); after an ALLOW the worker runs the action
 * here, always scoped to the calling agent and its user, never to ids from the model input.
 */
import {
  createRoutine,
  deleteRoutine,
  listRoutines,
  RoutineStoreError,
  updateRoutine,
  withUserContext,
} from '@magnet/db';
import type { RoutineJson, RoutinePatch } from '@magnet/db';
import type pg from 'pg';
import type { RoutinesSnapshot } from '../activities/environment-block.js';

/** Tool ref prefix of the first-party `routines` tool. */
export const ROUTINES_TOOL_PREFIX = 'routines@';
/** Tool error of create and resume in an unattended run: a routine may not spawn routines. */
export const ROUTINES_UNATTENDED_TEXT =
  'routines_unattended: routines cannot be created or resumed in an unattended run; ask the user in chat';
/** Tool error when the routine store could not be reached or failed; nothing was changed. */
export const ROUTINES_FAILED_TEXT =
  'routines_failed: the routine store is unavailable; nothing was changed, try again later';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown routines action';
/** The only role granted scheduling.routine for the worker; transaction-local. */
const ROUTINES_ROLE_SQL = 'SET LOCAL ROLE agent_worker_routines';
/** Actions that would start unattended work and so need a user in the loop. */
const ATTENDED_ONLY = new Set(['create', 'resume']);

/**
 * The tool error for an action an unattended run may not take, or undefined. Checked before the
 * Guard is asked, so a refused call is neither proposed nor counted as executed.
 */
export function unattendedRefusal(unattended: boolean, action: string): string | undefined {
  return unattended && ATTENDED_ONLY.has(action) ? ROUTINES_UNATTENDED_TEXT : undefined;
}

/** One routines tool call, with its scope from trusted step state. */
export interface RoutinesCall {
  pool: pg.Pool;
  userId: string;
  /** The calling agent: every action is limited to its routines. */
  agentId: string;
  unattended: boolean;
  /** The tool call's Guard request id; the create idempotency key. */
  requestId: string;
  action: string;
  /** Model input, already validated against the action schema. */
  input: Record<string, unknown>;
  logger?: { warn(obj: object, msg: string): void };
}

/** A routines result (JSON-serialisable) or a tool error text. */
export type RoutinesOutcome = { ok: true; result: unknown } | { ok: false; text: string };

type Handler = (c: pg.PoolClient, call: RoutinesCall) => Promise<unknown>;

/** True for a tool ref of the `routines` tool. */
export function isRoutinesTool(toolRef: string): boolean {
  return toolRef.startsWith(ROUTINES_TOOL_PREFIX);
}

const text = (input: Record<string, unknown>, key: string): string | undefined => {
  const v = input[key];
  return typeof v === 'string' ? v : undefined;
};

const author = (call: RoutinesCall) => `agent:${call.agentId}` as const;

/** The model-facing view of a routine. */
function view(r: RoutineJson) {
  const { id, name, cron, timezone, enabled, next_fire_at, prompt } = r;
  return { id, name, cron, timezone, enabled, next_fire_at, prompt };
}

async function list(c: pg.PoolClient, call: RoutinesCall) {
  const rows = await listRoutines(c, { userId: call.userId, agentId: call.agentId });
  return { routines: rows.map(view) };
}

async function create(c: pg.PoolClient, call: RoutinesCall) {
  const { input } = call;
  const routine = await createRoutine(c, {
    ...{ userId: call.userId, agentId: call.agentId, kind: 'schedule', eventFilter: null },
    ...{ name: text(input, 'name') ?? '', cron: text(input, 'cron') ?? '' },
    ...{ timezone: text(input, 'timezone') ?? '', prompt: text(input, 'prompt') ?? '' },
    enabled: input['enabled'] !== false,
    promptAuthor: author(call),
    requestId: call.requestId,
  });
  return { routine: view(routine) };
}

async function patchRoutine(c: pg.PoolClient, call: RoutinesCall, patch: RoutinePatch) {
  const routineId = text(call.input, 'routine_id') ?? '';
  const scope = { userId: call.userId, agentId: call.agentId, routineId };
  const routine = await updateRoutine(c, { ...scope, patch, promptAuthor: author(call) });
  return { routine: view(routine) };
}

function update(c: pg.PoolClient, call: RoutinesCall) {
  const { input } = call;
  const patch: RoutinePatch = {
    ...{ name: text(input, 'name'), cron: text(input, 'cron') },
    ...{ timezone: text(input, 'timezone'), prompt: text(input, 'prompt') },
  };
  return patchRoutine(c, call, patch);
}

async function remove(c: pg.PoolClient, call: RoutinesCall) {
  const routineId = text(call.input, 'routine_id') ?? '';
  await deleteRoutine(c, { userId: call.userId, agentId: call.agentId, routineId });
  return { deleted: routineId };
}

const HANDLERS: Record<string, Handler> = {
  list,
  create,
  update,
  pause: (c, call) => patchRoutine(c, call, { enabled: false }),
  resume: (c, call) => patchRoutine(c, call, { enabled: true }),
  delete: remove,
};

/** A store refusal becomes `<code>: <message>`; anything else is logged and hidden. */
function failed(call: RoutinesCall, err: unknown): RoutinesOutcome {
  if (err instanceof RoutineStoreError) return { ok: false, text: `${err.code}: ${err.message}` };
  const reason = err instanceof Error ? err.name : typeof err;
  const pgCode = (err as { code?: unknown } | null)?.code;
  call.logger?.warn(
    { action: call.action, agentId: call.agentId, reason, pgCode },
    'routines.failed',
  );
  return { ok: false, text: ROUTINES_FAILED_TEXT };
}

/**
 * Run one ALLOWed routines action in the user's row-level-security context as
 * `agent_worker_routines`. Never throws: a store refusal or any database error (after rollback)
 * comes back as a tool error.
 * @param call - action, model input and the trusted scope.
 * @returns the JSON result or a tool error text.
 */
export async function executeRoutines(call: RoutinesCall): Promise<RoutinesOutcome> {
  const handler = Object.hasOwn(HANDLERS, call.action) ? HANDLERS[call.action] : undefined;
  if (handler === undefined) return { ok: false, text: UNKNOWN_ACTION_TEXT };
  const refusal = unattendedRefusal(call.unattended, call.action);
  if (refusal !== undefined) return { ok: false, text: refusal };
  try {
    const result = await withUserContext(call.pool, call.userId, async (c) => {
      await c.query(ROUTINES_ROLE_SQL);
      return handler(c, call);
    });
    return { ok: true, result };
  } catch (err) {
    return failed(call, err);
  }
}

/**
 * Read this agent's routines once per step for its environment block, in the user's row-level-
 * security context as `agent_worker_routines`, and only when a routines tool is offered. Never
 * throws: a failed read is logged and comes back as `{ ok: false }`, so the step still runs.
 * @param scope - pool, user, the agent whose routines are read and the tools offered this step.
 * @returns the routines, the fact that they could not be read, or undefined without a routines tool.
 */
export async function loadAgentRoutines(scope: {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  tools: readonly { toolRef: string }[];
  logger?: { warn(obj: object, msg: string): void } | undefined;
}): Promise<RoutinesSnapshot | undefined> {
  const { pool, userId, agentId } = scope;
  if (!scope.tools.some((t) => isRoutinesTool(t.toolRef))) return undefined;
  try {
    const routines = await withUserContext(pool, userId, async (c) => {
      await c.query(ROUTINES_ROLE_SQL);
      return listRoutines(c, { userId, agentId });
    });
    return { ok: true, routines };
  } catch (err) {
    const reason = err instanceof Error ? err.name : typeof err;
    scope.logger?.warn({ agentId, reason }, 'routines.context_unreadable');
    return { ok: false };
  }
}

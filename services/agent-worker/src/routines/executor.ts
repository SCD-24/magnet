/**
 * Worker-side execution of the `routines` tool. The Guard only decides (routines@ on
 * internal:routines is worker-executed, no dispatch); after an ALLOW the worker reads routines
 * here, always scoped to the calling agent and its user, never to ids from the model input, and
 * sends every mutation to platform-api, which re-verifies the decision and owns the writes.
 */
import { listRoutines, RoutineStoreError, withUserContext } from '@magnet/db';
import type { RoutineJson } from '@magnet/db';
import { ROUTINE_MUTATION_ACTIONS } from '@magnet/runtime-contracts';
import type { RoutineActionRequest } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { RoutinesSnapshot } from '../activities/environment-block.js';
import type { RoutinesClient } from './client.js';

export type { RoutinesClient } from './client.js';

/** Tool ref prefix of the first-party `routines` tool. */
export const ROUTINES_TOOL_PREFIX = 'routines@';
/** Tool error of create and resume in an unattended run: a routine may not spawn routines. */
export const ROUTINES_UNATTENDED_TEXT =
  'routines_unattended: routines cannot be created or resumed in an unattended run; ask the user in chat';
/** Tool error when the routine store could not be reached or failed; nothing was changed. */
export const ROUTINES_FAILED_TEXT =
  'routines_failed: the routine store is unavailable; nothing was changed, try again later';
/** Tool error of a mutation when the worker has no platform-api client (ROUTINES_API_URL unset). */
export const ROUTINES_NOT_CONFIGURED_TEXT = 'routines_not_configured';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown routines action';
/** The worker's routines role: SELECT on scheduling.routine only; transaction-local. */
const ROUTINES_ROLE_SQL = 'SET LOCAL ROLE agent_worker_routines';
/** The one read action; it stays a direct SELECT in the worker. */
const LIST_ACTION = 'list';
/** Actions platform-api executes. */
const MUTATIONS: ReadonlySet<string> = new Set(ROUTINE_MUTATION_ACTIONS);
/** Actions that would start unattended work and so need a user in the loop. */
const ATTENDED_ONLY = new Set(['create', 'resume']);

/**
 * The tool error for an action an unattended run may not take, or undefined. Checked before the
 * Guard is asked, so a refused call is neither proposed nor counted as executed.
 */
export function unattendedRefusal(unattended: boolean, action: string): string | undefined {
  return unattended && ATTENDED_ONLY.has(action) ? ROUTINES_UNATTENDED_TEXT : undefined;
}

/** What the routines tool needs from the step besides the call. */
export interface RoutinesScope {
  /** User-context pool; the worker reads routines on it. */
  pool: pg.Pool;
  /** Sends ALLOWed mutations to platform-api; absent when ROUTINES_API_URL is unset. */
  routines?: RoutinesClient | undefined;
}

/** One routines tool call, with its scope from trusted step state. */
export interface RoutinesCall {
  pool: pg.Pool;
  client?: RoutinesClient | undefined;
  userId: string;
  /** The calling agent: every action is limited to its routines. */
  agentId: string;
  taskId: string;
  unattended: boolean;
  /** The tool call's Guard request id; the create idempotency key. */
  requestId: string;
  /** Id of the Guard's ALLOW decision; platform-api re-verifies it. */
  decisionId: string;
  /** Tool ref the Guard decided on; platform-api derives the action from its stored copy. */
  toolRef: string;
  action: string;
  /** Model input, normalised exactly as proposed to the Guard and validated against the schema. */
  input: Record<string, unknown>;
  logger?: { warn(obj: object, msg: string): void } | undefined;
}

/** A routines result (JSON-serialisable) or a tool error text. */
export type RoutinesOutcome = { ok: true; result: unknown } | { ok: false; text: string };

/** True for a tool ref of the `routines` tool. */
export function isRoutinesTool(toolRef: string): boolean {
  return toolRef.startsWith(ROUTINES_TOOL_PREFIX);
}

/** The model-facing view of a routine. */
function view(r: RoutineJson) {
  const { id, name, cron, timezone, enabled, next_fire_at, prompt, delivery } = r;
  const base = { id, name, cron, timezone, enabled, next_fire_at, prompt, delivery };
  return delivery === 'room' ? { ...base, room_id: r.delivery_room_id } : base;
}

/** This agent's routines, read as `agent_worker_routines` in the user's RLS context. */
function readRoutines(pool: pg.Pool, userId: string, agentId: string): Promise<RoutineJson[]> {
  return withUserContext(pool, userId, async (c) => {
    await c.query(ROUTINES_ROLE_SQL);
    return listRoutines(c, { userId, agentId });
  });
}

async function list(call: RoutinesCall): Promise<RoutinesOutcome> {
  const rows = await readRoutines(call.pool, call.userId, call.agentId);
  return { ok: true, result: { routines: rows.map(view) } };
}

/** The platform-api request of a mutation: ids from trusted step state, arguments as proposed. */
function ownerRequest(call: RoutinesCall): RoutineActionRequest {
  return {
    ...{ decisionId: call.decisionId, requestId: call.requestId, taskId: call.taskId },
    ...{ userId: call.userId, agentId: call.agentId, toolRef: call.toolRef },
    arguments: call.input,
  };
}

async function mutate(call: RoutinesCall): Promise<RoutinesOutcome> {
  if (call.client === undefined) return { ok: false, text: ROUTINES_NOT_CONFIGURED_TEXT };
  if (call.decisionId === '') {
    call.logger?.warn(
      { action: call.action, agentId: call.agentId, reason: 'no_decision_id' },
      'routines.failed',
    );
    return { ok: false, text: ROUTINES_FAILED_TEXT };
  }
  const res = await call.client.executeAction(ownerRequest(call));
  return res.ok ? { ok: true, result: res.result } : res;
}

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
 * Run one ALLOWed routines action: `list` in the user's row-level-security context as
 * `agent_worker_routines`, every mutation through platform-api. Never throws: a store refusal or
 * the owner's tool error comes back as is; a database error (after rollback), a network error, a
 * timeout or an invalid owner answer comes back as {@link ROUTINES_FAILED_TEXT}.
 * @param call - action, model input, the Guard decision and the trusted scope.
 * @returns the JSON result or a tool error text.
 */
export async function executeRoutines(call: RoutinesCall): Promise<RoutinesOutcome> {
  const isList = call.action === LIST_ACTION;
  if (!isList && !MUTATIONS.has(call.action)) return { ok: false, text: UNKNOWN_ACTION_TEXT };
  const refusal = unattendedRefusal(call.unattended, call.action);
  if (refusal !== undefined) return { ok: false, text: refusal };
  try {
    return await (isList ? list(call) : mutate(call));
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
    const routines = await readRoutines(pool, userId, agentId);
    return { ok: true, routines };
  } catch (err) {
    const reason = err instanceof Error ? err.name : typeof err;
    scope.logger?.warn({ agentId, reason }, 'routines.context_unreadable');
    return { ok: false };
  }
}

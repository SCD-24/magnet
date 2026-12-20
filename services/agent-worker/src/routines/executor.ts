import { listRoutines, RoutineStoreError, withUserContext } from '@magnet/db';
import type { RoutineJson } from '@magnet/db';
import { ROUTINE_MUTATION_ACTIONS } from '@magnet/runtime-contracts';
import type { RoutineActionRequest } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { RoutinesSnapshot } from '../activities/environment-block.js';
import type { RoutinesClient } from './client.js';

export type { RoutinesClient } from './client.js';

export const ROUTINES_TOOL_PREFIX = 'routines@';
export const ROUTINES_FAILED_TEXT =
  'routines_failed: the routine store is unavailable; nothing was changed, try again later';
export const ROUTINES_NOT_CONFIGURED_TEXT = 'routines_not_configured';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown routines action';
const ROUTINES_ROLE_SQL = 'SET LOCAL ROLE agent_worker_routines';
const LIST_ACTION = 'list';
const MUTATIONS: ReadonlySet<string> = new Set(ROUTINE_MUTATION_ACTIONS);
export interface RoutinesScope {
  pool: pg.Pool;
  routines?: RoutinesClient | undefined;
}

export interface RoutinesCall {
  pool: pg.Pool;
  client?: RoutinesClient | undefined;
  userId: string;
  agentId: string;
  taskId: string;
  unattended: boolean;
  requestId: string;
  decisionId: string;
  toolRef: string;
  action: string;
  input: Record<string, unknown>;
  logger?: { warn(obj: object, msg: string): void } | undefined;
}

export type RoutinesOutcome = { ok: true; result: unknown } | { ok: false; text: string };

export function isRoutinesTool(toolRef: string): boolean {
  return toolRef.startsWith(ROUTINES_TOOL_PREFIX);
}

function view(r: RoutineJson) {
  const { id, name, cron, timezone, enabled, next_fire_at, prompt, delivery } = r;
  const base = { id, name, cron, timezone, enabled, next_fire_at, prompt, delivery };
  return delivery === 'room' ? { ...base, room_id: r.delivery_room_id } : base;
}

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

export async function executeRoutines(call: RoutinesCall): Promise<RoutinesOutcome> {
  const isList = call.action === LIST_ACTION;
  if (!isList && !MUTATIONS.has(call.action)) return { ok: false, text: UNKNOWN_ACTION_TEXT };
  try {
    return await (isList ? list(call) : mutate(call));
  } catch (err) {
    return failed(call, err);
  }
}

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

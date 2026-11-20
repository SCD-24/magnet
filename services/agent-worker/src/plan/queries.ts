/**
 * The plan store calls of the worker. The worker has no table access to the plan store: it runs
 * the SECURITY DEFINER functions of schema runtime as `agent_worker_plan`, inside the user's
 * row-level-security transaction. The function name comes from a fixed map, never from model input.
 */
import { PLAN_ERROR_CODES } from '@magnet/api-contract/plan';
import type { PlanErrorCode } from '@magnet/api-contract/plan';
import type pg from 'pg';

/** The only role granted to run the plan functions for the worker; transaction-local. */
export const PLAN_ROLE_SQL = 'SET LOCAL ROLE agent_worker_plan';

/** The plan function each action that is on runs. */
export const PLAN_FUNCTIONS = {
  create: 'plan_create',
  update: 'plan_update',
  task: 'plan_task_set',
  verify: 'plan_record_checks',
  review: 'plan_request_review',
  record_review: 'plan_record_review',
  finding: 'plan_finding_set',
  map: 'plan_map',
  ship: 'plan_ship',
  state: 'plan_state',
  note: 'plan_note',
  decision: 'plan_note',
  show: 'plan_show',
} as const;

/** One plan function name. */
export type PlanFunction = (typeof PLAN_FUNCTIONS)[keyof typeof PLAN_FUNCTIONS];

/** SQLSTATE of a RAISE EXCEPTION without an ERRCODE: the plan functions' refusals. */
const RAISE_SQLSTATE = 'P0001';
/** SQLSTATE classes of a value the store cannot hold: data exception, integrity violation. */
const INVALID_CLASSES = ['22', '23'];
const SQLSTATE = /^[0-9A-Z]{5}$/;
const PLAN_CODES: ReadonlySet<string> = new Set(PLAN_ERROR_CODES);

/**
 * Run one plan function and return its jsonb result. plan_show takes no taint flag.
 * @param c - the client of the user transaction, already in the plan role.
 * @param fn - the function, from PLAN_FUNCTIONS.
 * @param taskId - the calling runtime task.
 * @param args - the function's p_args.
 * @param tainted - the function's p_tainted.
 * @returns the function's result.
 */
export async function callPlan(
  c: pg.PoolClient,
  fn: PlanFunction,
  taskId: string,
  args: Record<string, unknown>,
  tainted: boolean,
): Promise<Record<string, unknown>> {
  const res =
    fn === 'plan_show'
      ? await c.query<{ result: Record<string, unknown> }>(
          'SELECT runtime.plan_show($1, $2::jsonb) AS result',
          [taskId, JSON.stringify(args)],
        )
      : await c.query<{ result: Record<string, unknown> }>(
          `SELECT runtime.${fn}($1, $2::jsonb, $3) AS result`,
          [taskId, JSON.stringify(args), tainted],
        );
  return res.rows[0]?.result ?? {};
}

/** One sub-agent branch and folder the plan still has: what plan_left lists. */
export interface PlanLeftEntry {
  task: string;
  branch: string;
  path: string;
  state: string;
}

/**
 * List the sub-agent branches and folders of a plan that are still in place.
 * @param c - the client of the user transaction, already in the plan role.
 * @param taskId - the calling runtime task (the lead).
 * @param planId - the plan.
 * @returns plan_left's `left`; an empty array when it is absent.
 */
export async function callPlanLeft(
  c: pg.PoolClient,
  taskId: string,
  planId: string,
): Promise<PlanLeftEntry[]> {
  const res = await c.query<{ result: { left?: PlanLeftEntry[] } }>(
    'SELECT runtime.plan_left($1, $2::jsonb) AS result',
    [taskId, JSON.stringify({ plan: planId })],
  );
  return res.rows[0]?.result.left ?? [];
}

/**
 * The plan error code a database error stands for, if any.
 * @param err - what the call threw.
 * @returns the code of a plan refusal; 'plan_invalid' for a data exception or an integrity
 *   violation; undefined for anything else (the store is unavailable).
 */
export function refusalOf(err: unknown): PlanErrorCode | undefined {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code !== 'string' || !SQLSTATE.test(code)) return undefined;
  if (code === RAISE_SQLSTATE) {
    return typeof message === 'string' && PLAN_CODES.has(message)
      ? (message as PlanErrorCode)
      : undefined;
  }
  return INVALID_CLASSES.some((cls) => code.startsWith(cls)) ? 'plan_invalid' : undefined;
}

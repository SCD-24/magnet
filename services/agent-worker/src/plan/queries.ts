/**
 * The plan store calls of the worker. The worker has no table access to the plan store: it runs
 * the SECURITY DEFINER functions of schema runtime as `agent_worker_plan`, inside the user's
 * row-level-security transaction. The function name comes from a fixed map, never from model input.
 */
import { PLAN_ERROR_CODES } from '@magnet/api-contract/plan';
import type { PlanErrorCode } from '@magnet/api-contract/plan';
import type pg from 'pg';
import { refusalText } from './render.js';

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

/** The function of a ship that reports the pull request (input with `pr`, no `result`). */
export const PR_REPORT_FUNCTION = 'plan_pr_report';

/**
 * The request function of each action that asks the runtime to run (verify, checks and a ship without
 * result, with the worker's NATIVE_DEVELOPMENT on): it files a run row, and the runtime does the run.
 */
export const RUN_FUNCTIONS = {
  verify: 'plan_verify_request',
  checks: 'plan_checks_request',
  ship: 'plan_gate_request',
} as const;

/** One plan function name. */
export type PlanFunction =
  | (typeof PLAN_FUNCTIONS)[keyof typeof PLAN_FUNCTIONS]
  | typeof PR_REPORT_FUNCTION
  | (typeof RUN_FUNCTIONS)[keyof typeof RUN_FUNCTIONS];

/** Tool error when the plan store failed; nothing was changed. */
export const PLAN_FAILED_TEXT = 'plan_failed: the plan store is unavailable; try again later';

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

/** The savepoint the settings read runs under, so a failure of it leaves the transaction usable. */
const CONTEXT_SAVEPOINT = 'plan_context';

/** What runtime.plan_context answers. */
interface PlanContextRow {
  settings?: Record<string, unknown>;
  standards?: Record<string, unknown>;
  tainted?: boolean;
}

/** The context of a plan call: settings, the merged standards when there are any, the taint. */
export interface PlanContext {
  settings: Record<string, unknown>;
  standards?: Record<string, unknown>;
  tainted: boolean;
}

/**
 * Read the user's development settings for the calling task, in the transaction of the plan call
 * and under a savepoint that is rolled back on error: a failed statement would otherwise abort the
 * transaction and lose the plan result.
 * @param c - the client of the user transaction, already in the plan role.
 * @param taskId - the calling runtime task.
 * @param args - the function's p_args.
 * @returns the `settings` of plan_context (empty when absent), its merged `standards` when it has
 *   any, and `tainted`, true when a standards value or note came from the repository.
 * @throws what the query threw, after the rollback to the savepoint.
 */
export async function planContext(
  c: pg.PoolClient,
  taskId: string,
  args: Record<string, unknown>,
): Promise<PlanContext> {
  await c.query(`SAVEPOINT ${CONTEXT_SAVEPOINT}`);
  try {
    const res = await c.query<{ result: PlanContextRow }>(
      'SELECT runtime.plan_context($1, $2::jsonb) AS result',
      [taskId, JSON.stringify(args)],
    );
    await c.query(`RELEASE SAVEPOINT ${CONTEXT_SAVEPOINT}`);
    const row = res.rows[0]?.result;
    const standards = row?.standards;
    return {
      settings: row?.settings ?? {},
      ...(standards === undefined ? {} : { standards }),
      tainted: row?.tainted === true,
    };
  } catch (err) {
    await c.query(`ROLLBACK TO SAVEPOINT ${CONTEXT_SAVEPOINT}`);
    throw err;
  }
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

/**
 * The tool error text of a failed plan call: the refusal of the store, else PLAN_FAILED_TEXT with
 * the failure logged (action, agent, error name and SQLSTATE; never an argument value).
 * @param scope - the agent and the logger of the step.
 * @param action - the plan action that failed.
 * @param err - what the call threw.
 * @returns the text the model sees.
 */
export function failureText(
  scope: { agentId: string; logger?: { warn(obj: object, msg: string): void } | undefined },
  action: string,
  err: unknown,
): string {
  const code = refusalOf(err);
  if (code !== undefined) return refusalText(code);
  const reason = err instanceof Error ? err.name : typeof err;
  const pgCode = (err as { code?: unknown } | null)?.code;
  scope.logger?.warn({ action, agentId: scope.agentId, reason, pgCode }, 'plan.failed');
  return PLAN_FAILED_TEXT;
}

import { PLAN_ERROR_CODES } from '@magnet/api-contract/plan';
import type { PlanErrorCode } from '@magnet/api-contract/plan';
import type pg from 'pg';
import { refusalText } from './render.js';

export const PLAN_ROLE_SQL = 'SET LOCAL ROLE agent_worker_plan';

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

export const PR_REPORT_FUNCTION = 'plan_pr_report';

export const RUN_FUNCTIONS = {
  verify: 'plan_verify_request',
  checks: 'plan_checks_request',
  ship: 'plan_gate_request',
} as const;

export type PlanFunction =
  | (typeof PLAN_FUNCTIONS)[keyof typeof PLAN_FUNCTIONS]
  | typeof PR_REPORT_FUNCTION
  | (typeof RUN_FUNCTIONS)[keyof typeof RUN_FUNCTIONS];

export const PLAN_FAILED_TEXT = 'plan_failed: the plan store is unavailable; try again later';

const RAISE_SQLSTATE = 'P0001';
const INVALID_CLASSES = ['22', '23'];
const SQLSTATE = /^[0-9A-Z]{5}$/;
const PLAN_CODES: ReadonlySet<string> = new Set(PLAN_ERROR_CODES);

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

const CONTEXT_SAVEPOINT = 'plan_context';

interface PlanContextRow {
  settings?: Record<string, unknown>;
  standards?: Record<string, unknown>;
  tainted?: boolean;
}

export interface PlanContext {
  settings: Record<string, unknown>;
  standards?: Record<string, unknown>;
  tainted: boolean;
}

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

export interface PlanLeftEntry {
  task: string;
  branch: string;
  path: string;
  state: string;
}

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

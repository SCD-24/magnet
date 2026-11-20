/**
 * Worker-side execution of the `plan` tool. The Guard only decides (plan@ on internal:plan is
 * worker-executed); after an ALLOW the worker runs the action here through the plan functions of
 * the store, as `agent_worker_plan` in the user's row-level-security context. The functions decide
 * who the caller is from the task id; the worker passes only the task, the args and the taint flag.
 */
import { PLAN_ACTIONS, PLAN_UNAVAILABLE_TEXT } from '@magnet/api-contract/plan';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { VM_OUTPUT_TAINT, wrapUntrusted } from '../activities/untrusted-output.js';
import { planArgs } from './args.js';
import type { PlanArgsScope } from './args.js';
import { callPlan, callPlanLeft, PLAN_FUNCTIONS, PLAN_ROLE_SQL, refusalOf } from './queries.js';
import type { PlanFunction } from './queries.js';
import { refusalText, renderResult } from './render.js';
import { requestReview, REVIEW_ACTION } from './review.js';
import type { ReviewOutcome, ReviewStep } from './review.js';

/** Tool ref prefix of the first-party `plan` tool. */
export const PLAN_TOOL_PREFIX = 'plan@';
/** Tool error when the plan store failed; nothing was changed. */
export const PLAN_FAILED_TEXT = 'plan_failed: the plan store is unavailable; try again later';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown plan action';

/** True for a tool ref of the `plan` tool. */
export function isPlanTool(toolRef: string): boolean {
  return toolRef.startsWith(PLAN_TOOL_PREFIX);
}

/** What a plan call needs from the step. */
export interface PlanStep extends PlanArgsScope {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  /** The calling runtime task: the plan functions derive the caller from it. */
  taskId: string;
  /** Guard taint labels of the round; any marks what the call writes as from outside content. */
  taint?: readonly string[] | undefined;
  logger?: { warn(obj: object, msg: string): void } | undefined;
  /** Set once a plan write is committed: the step must not re-run the model and write again. */
  executed?: boolean;
}

/** One plan call: the action and the model input, already validated against its schema. */
export interface PlanCall {
  step: PlanStep;
  action: string;
  input: Record<string, unknown>;
}

/** A plan result (the function's jsonb) or a tool error text. */
export type PlanOutcome =
  { ok: true; result: Record<string, unknown> } | { ok: false; text: string };

/** The function an action runs; undefined for an unknown action or one that is not on. */
function functionOf(action: string): PlanFunction | undefined {
  return Object.hasOwn(PLAN_FUNCTIONS, action)
    ? PLAN_FUNCTIONS[action as keyof typeof PLAN_FUNCTIONS]
    : undefined;
}

/** The tool error of a failed call: a store refusal, else the store is unavailable (logged). */
function failed(call: PlanCall, err: unknown): PlanOutcome {
  const code = refusalOf(err);
  if (code !== undefined) return { ok: false, text: refusalText(code) };
  const reason = err instanceof Error ? err.name : typeof err;
  const pgCode = (err as { code?: unknown } | null)?.code;
  const { agentId, logger } = call.step;
  logger?.warn({ action: call.action, agentId, reason, pgCode }, 'plan.failed');
  return { ok: false, text: PLAN_FAILED_TEXT };
}

/** True for the calls that end a plan's sub-agent work: an abandon, and a ship that carried a result. */
function listsLeft(call: PlanCall): boolean {
  return call.action === 'state'
    ? call.input['to'] === 'abandon'
    : call.action === 'ship' && Object.hasOwn(call.input, 'result');
}

/** The function's result, plus the sub-agent branches and folders left when the call ends the plan. */
async function runInTransaction(
  c: pg.PoolClient,
  call: PlanCall,
  fn: PlanFunction,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { taskId, taint = [] } = call.step;
  const result = await callPlan(c, fn, taskId, args, taint.length > 0);
  if (!listsLeft(call)) return result;
  return { ...result, left: await callPlanLeft(c, taskId, String(args['plan'])) };
}

/**
 * Run one ALLOWed plan action through its plan function. Never throws: a refusal of the store
 * comes back as `plan_refused: <code> (<hint>)`, any other failure (after rollback) as PLAN_FAILED_TEXT.
 * An action that is not on answers PLAN_UNAVAILABLE_TEXT without touching the store.
 * @param call - the step, the action and the validated input.
 * @returns the function's result or a tool error text.
 */
export async function executePlan(call: PlanCall): Promise<PlanOutcome> {
  const row = PLAN_ACTIONS.find((a) => a.name === call.action);
  if (row === undefined) return { ok: false, text: UNKNOWN_ACTION_TEXT };
  const fn = functionOf(call.action);
  if (!row.on || fn === undefined) return { ok: false, text: PLAN_UNAVAILABLE_TEXT };
  const built = planArgs(call.action, call.input, call.step);
  if (!built.ok) return built;
  const { pool, userId } = call.step;
  try {
    const result = await withUserContext(pool, userId, async (c) => {
      await c.query(PLAN_ROLE_SQL);
      return runInTransaction(c, call, fn, built.args);
    });
    return { ok: true, result };
  } catch (err) {
    return failed(call, err);
  }
}

/** True when the action read and wrote nothing: show, and map with op read. */
function isRead(action: string, input: Record<string, unknown>): boolean {
  return action === 'show' || (action === 'map' && input['op'] === 'read');
}

/** True when the result, or the `plan` summary a write result nests, is marked tainted. */
function isTainted(result: Record<string, unknown>): boolean {
  const plan = result['plan'];
  const nested = typeof plan === 'object' && plan !== null && 'tainted' in plan && plan.tainted;
  return result['tainted'] === true || nested === true;
}

/**
 * Run an ALLOWed plan tool use and shape its tool result. Plan text comes from repositories and
 * other agents, so every result is wrapped as untrusted; a result that is `tainted`, or whose
 * `plan` summary is, carries the `web` taint. A committed write marks the step executed. A
 * `review` use files the request and ends as the spawn call of its reviewer instead.
 * @param step - pool, user, agent, task, tools, taint, logger, spawn refusal and origin of the step.
 * @param use - the tool use id, model name, validated input and the tool's action.
 * @returns a tool_result block: the wrapped result as JSON, or an error; for `review`, the spawn call.
 */
export async function runPlanCall(
  step: ReviewStep,
  use: { toolUseId: string; modelName: string; input: unknown; action: string },
): Promise<ReviewOutcome> {
  const raw = typeof use.input === 'object' && use.input !== null ? use.input : {};
  const input = raw as Record<string, unknown>;
  if (use.action === REVIEW_ACTION) {
    return requestReview(step, { toolUseId: use.toolUseId, input }, executePlan);
  }
  const res = await executePlan({ step, action: use.action, input });
  const block = { type: 'tool_result' as const, toolUseId: use.toolUseId };
  if (!res.ok) return { result: { ...block, content: res.text, isError: true } };
  if (!isRead(use.action, input)) step.executed = true;
  const content = wrapUntrusted(
    use.modelName,
    JSON.stringify(renderResult(use.action, input, res.result)),
  );
  const taint = isTainted(res.result) ? { taint: [VM_OUTPUT_TAINT] } : {};
  return { result: { ...block, content, isError: false, ...taint } };
}

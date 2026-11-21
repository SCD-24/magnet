/**
 * Worker-side execution of the `plan` tool. The Guard only decides (plan@ on internal:plan is
 * worker-executed); after an ALLOW the worker runs the action here through the plan functions of
 * the store, as `agent_worker_plan` in the user's row-level-security context. The functions decide
 * who the caller is from the task id; the worker passes only the task, the args and the taint flag.
 */
import { DEV_SETTINGS } from '@magnet/api-contract/dev-settings';
import type { DevSettingKey } from '@magnet/api-contract/dev-settings';
import { PLAN_ACTIONS, PLAN_UNAVAILABLE_TEXT } from '@magnet/api-contract/plan';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { VM_OUTPUT_TAINT, wrapUntrusted } from '../activities/untrusted-output.js';
import { planArgs } from './args.js';
import type { PlanArgsScope } from './args.js';
import {
  callPlan,
  callPlanLeft,
  failureText,
  planContext,
  PLAN_FUNCTIONS,
  PLAN_ROLE_SQL,
  PR_REPORT_FUNCTION,
  RUN_FUNCTIONS,
} from './queries.js';
import type { PlanContext, PlanFunction } from './queries.js';
import { renderResult } from './render.js';
import { requestReview, REVIEW_ACTION } from './review.js';
import type { ReviewOutcome, ReviewStep } from './review.js';
import { requestRun } from './runs.js';

/** Tool ref prefix of the first-party `plan` tool. */
export const PLAN_TOOL_PREFIX = 'plan@';
export { PLAN_FAILED_TEXT } from './queries.js';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown plan action';
/** Tool error of a verify the store left to the agent when it gave no commit and no checks. */
export const SELF_RUN_NEEDS_RESULTS_TEXT =
  'verify: this repository has no approved checks yet. Propose them with plan checks, or report your own results with commit and checks (recorded as self-run)';
/** Tool error of a verify without commit and checks while NATIVE_DEVELOPMENT is off. */
export const SELF_RUN_ONLY_NEEDS_RESULTS_TEXT =
  'verify: report your own results with commit and checks (recorded as self-run)';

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
  /** The deployment flag NATIVE_DEVELOPMENT: off, `checks` is unavailable and verify records the lead's own results. */
  nativeDevelopment?: boolean | undefined;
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

/** Tool error of a ship that carries both a result and a pull-request report. */
export const SHIP_RESULT_AND_PR_TEXT = 'invalid: give result or pr, not both';

/** True for a ship that reports the pull request: it has `pr` and no `result`. */
function isPrReport(action: string, input: Record<string, unknown>): boolean {
  return action === 'ship' && Object.hasOwn(input, 'pr') && !Object.hasOwn(input, 'result');
}

/** The tool error of a failed call: a store refusal, else the store is unavailable (logged). */
function failed(call: PlanCall, err: unknown): PlanOutcome {
  return { ok: false, text: failureText(call.step, call.action, err) };
}

/** True for the calls that end a plan's sub-agent work: an abandon, and a ship that carried a result. */
function listsLeft(call: PlanCall): boolean {
  return call.action === 'state'
    ? call.input['to'] === 'abandon'
    : call.action === 'ship' && Object.hasOwn(call.input, 'result');
}

/** The views of a show that carry the user's settings: the ones of one plan's progress. */
const SETTINGS_VIEWS: ReadonlySet<unknown> = new Set(['summary', 'next', 'brief']);

/** The views of a show that also carry the merged development standards. */
const STANDARDS_VIEWS: ReadonlySet<unknown> = new Set(['summary', 'brief']);

/** The settings that are on in the catalogue, each as its value only; undefined when none. */
function onSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const on = Object.entries(settings).filter(([key]) => DEV_SETTINGS[key as DevSettingKey]?.on);
  return Object.fromEntries(on);
}

/** The `standards` and `tainted` a show result gains from the context; none for other views. */
function standardsPart(result: Record<string, unknown>, ctx: PlanContext): Record<string, unknown> {
  if (ctx.standards === undefined || !STANDARDS_VIEWS.has(result['view'])) return {};
  const tainted = result['tainted'] === true || ctx.tainted;
  return { standards: ctx.standards, ...(tainted ? { tainted: true } : {}) };
}

/**
 * The show result with the user's settings added. A failure of the settings read never fails the
 * show: it is logged without arguments and the result comes back without `settings`.
 */
async function withSettings(
  c: pg.PoolClient,
  call: PlanCall,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (call.action !== 'show' || !SETTINGS_VIEWS.has(result['view'])) return result;
  try {
    const ctx = await planContext(c, call.step.taskId, args);
    return { ...result, settings: onSettings(ctx.settings), ...standardsPart(result, ctx) };
  } catch (err) {
    const reason = err instanceof Error ? err.name : typeof err;
    const pgCode = (err as { code?: unknown } | null)?.code;
    const { agentId, logger } = call.step;
    logger?.warn({ action: call.action, agentId, reason, pgCode }, 'plan.context_failed');
    return result;
  }
}

/** The function's result, plus the sub-agent branches and folders left when the call ends the plan. */
async function runInTransaction(
  c: pg.PoolClient,
  call: PlanCall,
  fn: PlanFunction,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { taskId, taint = [] } = call.step;
  // A pull-request report repeats outside text, so it is always tainted; so is repo_standards.
  const tainted =
    fn === PR_REPORT_FUNCTION || taint.length > 0 || Object.hasOwn(call.input, 'repo_standards');
  const result = await callPlan(c, fn, taskId, args, tainted);
  if (call.action === 'show') return withSettings(c, call, args, result);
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
  const fn = isPrReport(call.action, call.input) ? PR_REPORT_FUNCTION : functionOf(call.action);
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

/** The tool result block of a use, as a successful or failed result. */
function block(toolUseId: string) {
  return { type: 'tool_result' as const, toolUseId };
}

/** The tool result of a plan result: wrapped as untrusted, tainted when the result is. */
function shaped(
  use: { toolUseId: string; modelName: string; action: string },
  input: Record<string, unknown>,
  result: Record<string, unknown>,
): ReviewOutcome {
  const content = wrapUntrusted(
    use.modelName,
    JSON.stringify(renderResult(use.action, input, result)),
  );
  const taint = isTainted(result) ? { taint: [VM_OUTPUT_TAINT] } : {};
  return { result: { ...block(use.toolUseId), content, isError: false, ...taint } };
}

/** True when a verify input carries the agent's own results: a commit and checks. */
function hasOwnResults(input: Record<string, unknown>): boolean {
  return Object.hasOwn(input, 'commit') && Object.hasOwn(input, 'checks');
}

/** Run one use through its own plan function and shape its result. */
async function plainCall(
  step: ReviewStep,
  use: { toolUseId: string; modelName: string; action: string },
  input: Record<string, unknown>,
): Promise<ReviewOutcome> {
  const res = await executePlan({ step, action: use.action, input });
  if (!res.ok) return { result: { ...block(use.toolUseId), content: res.text, isError: true } };
  if (!isRead(use.action, input)) step.executed = true;
  return shaped(use, input, res.result);
}

/**
 * Run a verify or checks use by asking the runtime. A filed run ends as its spawn call; a verify
 * the store left to the agent (no approved check of any tier) records the agent's own results
 * when it gave both a commit and checks, and is a tool error otherwise.
 */
async function runRequested(
  step: ReviewStep,
  use: { toolUseId: string; modelName: string; action: string },
  input: Record<string, unknown>,
): Promise<ReviewOutcome> {
  const fn = RUN_FUNCTIONS[use.action as keyof typeof RUN_FUNCTIONS];
  const out = await requestRun(step, { toolUseId: use.toolUseId, action: use.action, input }, fn);
  if ('spawn' in out) return out;
  if ('error' in out)
    return { result: { ...block(use.toolUseId), content: out.error, isError: true } };
  if (use.action !== 'verify' || out.answer['mode'] !== 'self')
    return shaped(use, input, out.answer);
  if (hasOwnResults(input)) {
    return plainCall(step, use, input);
  }
  const content = SELF_RUN_NEEDS_RESULTS_TEXT;
  return { result: { ...block(use.toolUseId), content, isError: true } };
}

/** True for an action the runtime runs: verify, checks, and a ship that carries no result and no pr. */
function asksRuntime(action: string, input: Record<string, unknown>): boolean {
  return (
    Object.hasOwn(RUN_FUNCTIONS, action) &&
    (action !== 'ship' || !(Object.hasOwn(input, 'result') || Object.hasOwn(input, 'pr')))
  );
}

/**
 * Run an ALLOWed plan tool use and shape its tool result. Plan text comes from repositories and
 * other agents, so every result is wrapped as untrusted; a result that is `tainted`, or whose
 * `plan` summary is, carries the `web` taint. A committed write marks the step executed. A
 * `review` use files the request and ends as the spawn call of its reviewer instead. With the
 * step's `nativeDevelopment` on, a `verify`, `checks` or result-less `ship` use asks the runtime to run and ends
 * as a spawn call too; with it off, `checks` is unavailable and `verify` records the agent's results, or says to
 * report them when it gave no commit and checks (no query).
 * @param step - pool, user, agent, task, tools, taint, logger, spawn refusal and origin of the step.
 * @param use - the tool use id, model name, validated input and the tool's action.
 * @returns a tool_result block: the wrapped result as JSON, or an error; for `review`, `verify`
 *   and `checks`, possibly the spawn call.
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
  if (use.action === 'ship' && Object.hasOwn(input, 'pr')) {
    return Object.hasOwn(input, 'result')
      ? { result: { ...block(use.toolUseId), content: SHIP_RESULT_AND_PR_TEXT, isError: true } }
      : plainCall(step, use, input);
  }
  if (step.nativeDevelopment === true && asksRuntime(use.action, input)) {
    return runRequested(step, use, input);
  }
  if (use.action === 'verify' && !hasOwnResults(input)) {
    const content = SELF_RUN_ONLY_NEEDS_RESULTS_TEXT;
    return { result: { ...block(use.toolUseId), content, isError: true } };
  }
  return plainCall(step, use, input);
}

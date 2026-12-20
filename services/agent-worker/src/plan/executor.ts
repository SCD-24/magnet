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

export const PLAN_TOOL_PREFIX = 'plan@';
export { PLAN_FAILED_TEXT } from './queries.js';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown plan action';
export const SELF_RUN_NEEDS_RESULTS_TEXT =
  'verify: this repository has no approved checks yet. Propose them with plan checks, or report your own results with commit and checks (recorded as self-run)';
export const SELF_RUN_ONLY_NEEDS_RESULTS_TEXT =
  'verify: report your own results with commit and checks (recorded as self-run)';

export function isPlanTool(toolRef: string): boolean {
  return toolRef.startsWith(PLAN_TOOL_PREFIX);
}

export interface PlanStep extends PlanArgsScope {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  taskId: string;
  taint?: readonly string[] | undefined;
  logger?: { warn(obj: object, msg: string): void } | undefined;
  nativeDevelopment?: boolean | undefined;
  executed?: boolean;
}

export interface PlanCall {
  step: PlanStep;
  action: string;
  input: Record<string, unknown>;
}

export type PlanOutcome =
  { ok: true; result: Record<string, unknown> } | { ok: false; text: string };

function functionOf(action: string): PlanFunction | undefined {
  return Object.hasOwn(PLAN_FUNCTIONS, action)
    ? PLAN_FUNCTIONS[action as keyof typeof PLAN_FUNCTIONS]
    : undefined;
}

export const SHIP_RESULT_AND_PR_TEXT = 'invalid: give result or pr, not both';

function isPrReport(action: string, input: Record<string, unknown>): boolean {
  return action === 'ship' && Object.hasOwn(input, 'pr') && !Object.hasOwn(input, 'result');
}

function failed(call: PlanCall, err: unknown): PlanOutcome {
  return { ok: false, text: failureText(call.step, call.action, err) };
}

function listsLeft(call: PlanCall): boolean {
  return call.action === 'state'
    ? call.input['to'] === 'abandon'
    : call.action === 'ship' && Object.hasOwn(call.input, 'result');
}

const SETTINGS_VIEWS: ReadonlySet<unknown> = new Set(['summary', 'next', 'brief']);

const STANDARDS_VIEWS: ReadonlySet<unknown> = new Set(['summary', 'brief']);

function onSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const on = Object.entries(settings).filter(([key]) => DEV_SETTINGS[key as DevSettingKey]?.on);
  return Object.fromEntries(on);
}

function standardsPart(result: Record<string, unknown>, ctx: PlanContext): Record<string, unknown> {
  if (ctx.standards === undefined || !STANDARDS_VIEWS.has(result['view'])) return {};
  const tainted = result['tainted'] === true || ctx.tainted;
  return { standards: ctx.standards, ...(tainted ? { tainted: true } : {}) };
}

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

async function runInTransaction(
  c: pg.PoolClient,
  call: PlanCall,
  fn: PlanFunction,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { taskId, taint = [] } = call.step;
  const tainted =
    fn === PR_REPORT_FUNCTION || taint.length > 0 || Object.hasOwn(call.input, 'repo_standards');
  const result = await callPlan(c, fn, taskId, args, tainted);
  if (call.action === 'show') return withSettings(c, call, args, result);
  if (!listsLeft(call)) return result;
  return { ...result, left: await callPlanLeft(c, taskId, String(args['plan'])) };
}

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

function isRead(action: string, input: Record<string, unknown>): boolean {
  return action === 'show' || (action === 'map' && input['op'] === 'read');
}

function isTainted(result: Record<string, unknown>): boolean {
  const plan = result['plan'];
  const nested = typeof plan === 'object' && plan !== null && 'tainted' in plan && plan.tainted;
  return result['tainted'] === true || nested === true;
}

function block(toolUseId: string) {
  return { type: 'tool_result' as const, toolUseId };
}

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

function hasOwnResults(input: Record<string, unknown>): boolean {
  return Object.hasOwn(input, 'commit') && Object.hasOwn(input, 'checks');
}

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

function asksRuntime(action: string, input: Record<string, unknown>): boolean {
  return (
    Object.hasOwn(RUN_FUNCTIONS, action) &&
    (action !== 'ship' || !(Object.hasOwn(input, 'result') || Object.hasOwn(input, 'pr')))
  );
}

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

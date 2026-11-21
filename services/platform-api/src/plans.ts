/**
 * The Plan view routes: `GET /v1/agents/:id/plans[?thread=]` and `GET /v1/plans/:id`. Every text
 * field of a plan is text an agent wrote; the answers carry it as plain text, and `pr_url` is the
 * only link (an https URL or null). They are not behind NATIVE_DEVELOPMENT. The user's plan actions
 * (plan-actions.ts) are routed from here too and answer the same detail.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PLAN_RISK_FLAGS } from '@magnet/api-contract/plan';
import type { PlanStatus } from '@magnet/api-contract/plan';
import { PlanDetail, PlanList, httpsUrl } from '@magnet/api-contract/plan-view';
import type { PlanListItem, PlanNeeds } from '@magnet/api-contract/plan-view';
import { sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { COMPUTER_RPC_TIMEOUT_MS } from './computer-wake.js';
import type { ComputerWakesDeps } from './computer-wakes.js';
import { dispatchStandardsDecide, isStandardsDecideRoute } from './development-standards.js';
import { ULID } from './paging.js';
import { dispatchPlanActions, isPlanActionRoute } from './plan-actions.js';
import { dispatchPlanChecks, isPlanCheckRoute } from './plan-checks.js';
import { isPlanGateRoute } from './plan-gate.js';
import { loadPlanStandards } from './plan-standards-store.js';
import type { PlanStandardsView } from './plan-standards-store.js';
import { iso, listPlans, loadPlan } from './plans-store.js';
import type { PlanListRow, StoredPlan } from './plans-store.js';

/** Path of an agent's plans; capture 1 is the agent id. */
export const PLANS_AGENT_PATH = /^\/v1\/agents\/([^/]+)\/plans$/;
/** Path of one plan; capture 1 is the plan id. */
export const PLAN_PATH = /^\/v1\/plans\/([^/]+)$/;

/**
 * Dependencies of the Plan view routes. `nativeDevelopment` is the deployment flag: only while it
 * is true do the check routes answer, the detail carry `check_setup` and `standards`, and `needs`
 * answer 'checks'.
 */
export type PlansDeps = {
  pool: pg.Pool;
  nativeDevelopment?: boolean | undefined;
} & ComputerWakesDeps;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const RPC = { timeoutMs: COMPUTER_RPC_TIMEOUT_MS };
/** The only plan status that can be stalled. */
const OPEN_STATUS: PlanStatus = 'open';
/** The plan statuses whose pending check proposals the user is asked about. */
const CHECKS_STATUSES: readonly string[] = ['open', 'paused', 'needs_user'];

/** The plan fields {@link needsOf} reads. */
export interface NeedsFields {
  status: string;
  approval_required: boolean;
  approved_at: unknown;
  /** A finding with ack_required and no acked_at exists. */
  ack_pending: boolean;
  /** The plan's repository has a pending check proposal. */
  checks_pending: boolean;
  /** The plan's gate waits for the user's acknowledgement. */
  gate_waiting: boolean;
  /** A pull-request step of the plan, which is ready to ship, was held back lately. */
  pr_held: boolean;
}

/**
 * What the plan waits on from the user. Pure.
 * @param plan - the plan's status, approval fields, whether a check proposal waits, whether its
 *   gate waits for an ack, whether a pull-request step was held back and whether a finding waits
 *   for an ack.
 * @param standardsPending - the plan's repo standards document waits for the user; only the detail
 *   knows it, so the list leaves it false.
 * @returns 'answer' for a plan in needs_user, else 'approval' when it needs an approval it does
 *   not have, else 'checks' for an open or paused plan whose repository has a pending proposal,
 *   else 'gate_ack' when its gate waits for the user, else 'pr_blocked' when a pull-request step
 *   was held back, else 'acknowledgement' when a finding waits for one, else 'standards' when the
 *   repo standards document waits for the user, else null.
 */
export function needsOf(plan: NeedsFields, standardsPending = false): PlanNeeds | null {
  if (plan.status === 'needs_user') return 'answer';
  if (plan.approval_required && plan.approved_at === null) return 'approval';
  if (plan.checks_pending && CHECKS_STATUSES.includes(plan.status)) return 'checks';
  if (plan.gate_waiting) return 'gate_ack';
  if (plan.pr_held) return 'pr_blocked';
  if (plan.ack_pending) return 'acknowledgement';
  return standardsPending ? 'standards' : null;
}

/**
 * Whether a plan could be stalled: its status is exactly 'open' (a paused, needs_user,
 * ready_to_ship, shipped or abandoned plan never is), it waits on nothing from the user and has no
 * unfinished linked task. Pure.
 * @param status - plan status.
 * @param needs - what the plan waits on from the user.
 * @param liveTasks - linked tasks that are not finished.
 */
export function isStallCandidate(
  status: string,
  needs: PlanNeeds | null,
  liveTasks: number,
): boolean {
  return status === OPEN_STATUS && needs === null && liveTasks === 0;
}

/**
 * Whether a plan is stalled. Pure.
 * @param candidate - the result of {@link isStallCandidate}.
 * @param pendingWake - whether the agent has a pending wake; null when that could not be read.
 * @returns false for a plan that is not a candidate; else null when the wakes are unknown (never a
 *   guess), else true exactly when the agent has no pending wake.
 */
export function stalledOf(candidate: boolean, pendingWake: boolean | null): boolean | null {
  if (!candidate) return false;
  return pendingWake === null ? null : !pendingWake;
}

/**
 * Whether the agent has a pending wake; null when there is no computer client, VMs are not
 * available or the call fails.
 */
async function hasPendingWake(
  deps: PlansDeps,
  userId: string,
  agentId: string,
): Promise<boolean | null> {
  const { computer } = deps;
  if (deps.computerVmsAvailable === false || computer === undefined) return null;
  try {
    const { wakes } = await computer.listWakes({ userId, agentId }, RPC);
    return wakes.length > 0;
  } catch {
    return null;
  }
}

/** The pending-wake answer for `agentId`, read only when some plan is a stall candidate. */
function wakeLookup(
  deps: PlansDeps,
  userId: string,
  agentId: string,
  anyCandidate: boolean,
): Promise<boolean | null> {
  return anyCandidate ? hasPendingWake(deps, userId, agentId) : Promise.resolve(false);
}

/** One listed plan as the contract has it. */
function toListItem(r: PlanListRow, pendingWake: boolean | null): PlanListItem {
  const needs = needsOf(r);
  return {
    id: r.id,
    agent_id: r.agent_id,
    repo_label: r.repo_label,
    status: r.status as PlanListItem['status'],
    needs,
    stalled: stalledOf(isStallCandidate(r.status, needs, r.live_tasks), pendingWake),
    question: r.question,
    tasks_total: r.tasks_total,
    tasks_done: r.tasks_done,
    thread_ids: r.thread_ids,
    updated_at: iso(r.updated_at),
  };
}

/** Handle `GET /v1/agents/:id/plans[?thread=]`. */
async function listRoute(
  deps: PlansDeps,
  userId: string,
  agentId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const thread = new URL(req.url ?? '/', 'http://x').searchParams.get('thread');
  if (!ULID.test(agentId) || (thread !== null && !ULID.test(thread))) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid id');
  }
  const withChecks = deps.nativeDevelopment === true;
  const rows = await listPlans(deps.pool, userId, agentId, thread ?? undefined, withChecks);
  const anyCandidate = rows.some((r) => isStallCandidate(r.status, needsOf(r), r.live_tasks));
  const pendingWake = await wakeLookup(deps, userId, agentId, anyCandidate);
  const body = PlanList.parse({ plans: rows.map((r) => toListItem(r, pendingWake)) });
  sendJson(res, HTTP_OK, body);
}

/** The risk flags of the stored risk object, each true only when stored true. */
function toRisk(risk: Record<string, unknown>): PlanDetail['risk'] {
  const flag = (name: (typeof PLAN_RISK_FLAGS)[number]): boolean => risk[name] === true;
  return {
    deletes_data: flag('deletes_data'),
    changes_public_contract: flag('changes_public_contract'),
    changes_stored_format: flag('changes_stored_format'),
  };
}

/** The plan detail as the contract has it, before parsing (which drops the row's other fields). */
function toDetail(
  s: StoredPlan,
  needs: PlanNeeds | null,
  stalled: boolean | null,
  standards: PlanStandardsView | null | undefined,
): unknown {
  const { plan: p } = s;
  const { risk, approved_at, created_at, updated_at, ...fields } = p;
  return {
    ...fields,
    risk: toRisk(risk),
    approved_at: approved_at === null ? null : iso(approved_at),
    pr_url: httpsUrl(p.pr_url),
    needs,
    stalled,
    created_at: iso(created_at),
    updated_at: iso(updated_at),
    ...{ tasks: s.tasks, checks: s.checks, reviews: s.reviews, findings: s.findings },
    ...{ notes: s.notes, map: s.map, usage: s.usage },
    ...(s.check_setup === undefined ? {} : { check_setup: s.check_setup }),
    ...(s.gates === undefined ? {} : s.gates),
    ...(standards === undefined ? {} : { standards }),
  };
}

/** Handle `GET /v1/plans/:id`. */
async function detailRoute(
  deps: PlansDeps,
  userId: string,
  planId: string,
  res: ServerResponse,
): Promise<void> {
  if (!ULID.test(planId)) return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid id');
  const stored = await loadPlan(deps.pool, userId, planId, deps.nativeDevelopment === true);
  if (stored === undefined) {
    return sendError(res, HTTP_NOT_FOUND, 'plan_not_found', 'plan not found');
  }
  const standards =
    deps.nativeDevelopment === true
      ? await loadPlanStandards(deps.pool, userId, planId)
      : undefined;
  const needs = needsOf(stored.plan, standards?.repo?.state === 'pending');
  const candidate = isStallCandidate(stored.plan.status, needs, stored.live_tasks);
  const pendingWake = await wakeLookup(deps, userId, stored.plan.agent_id, candidate);
  const stalled = stalledOf(candidate, pendingWake);
  const body = PlanDetail.parse(toDetail(stored, needs, stalled, standards));
  sendJson(res, HTTP_OK, body);
}

/**
 * Whether a request is one of the Plan view routes: GET on the two read paths, POST on one of
 * the three plan action paths, one of the four plan check routes, the standards decide route or
 * one of the gate routes (dispatched by dispatchPlanGate).
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isPlansRoute(method: string | undefined, path: string): boolean {
  const read = method === 'GET' && (PLANS_AGENT_PATH.test(path) || PLAN_PATH.test(path));
  const other = isPlanActionRoute(method, path) || isPlanCheckRoute(method, path);
  return read || other || isPlanGateRoute(method, path) || isStandardsDecideRoute(method, path);
}

/**
 * Route a request to the Plan view handlers.
 * @param deps - main pool and the Computer Runtime client (for the agent's pending wakes).
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the request is not a Plan view route.
 */
export function dispatchPlans(
  deps: PlansDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isPlansRoute(req.method, path)) return null;
  if (isPlanGateRoute(req.method, path)) return null;
  const sendDetail = (planId: string): Promise<void> => detailRoute(deps, userId, planId, res);
  const decide = dispatchStandardsDecide(deps, userId, req, path, res, sendDetail);
  if (decide !== null) return decide;
  const action = dispatchPlanActions(deps, userId, req, path, res, sendDetail);
  if (action !== null) return action;
  const checks = dispatchPlanChecks(deps, userId, req, path, res);
  if (checks !== null) return checks;
  const agent = PLANS_AGENT_PATH.exec(path);
  if (agent !== null) return listRoute(deps, userId, agent[1] ?? '', req, res);
  return detailRoute(deps, userId, PLAN_PATH.exec(path)?.[1] ?? '', res);
}

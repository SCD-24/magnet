import { createHash } from 'node:crypto';
import {
  DecideChecksBody,
  SetCheckBody,
  SetRepoChecksBody,
  type CheckProposalView,
  type PlanChecksView,
  type RepoCheckView,
} from '@magnet/api-contract/plan-view';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { FIXED_TIME, fixtureId } from './ids.js';
import { STATUS_NOT_FOUND, STATUS_OK, readBody, sendJson, type Handler } from './http.js';

const DECISION_PATH = /^\/v1\/plans\/([^/]+)\/checks\/decision$/;
const SETTING_PATH = /^\/v1\/plans\/([^/]+)\/checks\/setting$/;
const CHECK_PATH = /^\/v1\/plans\/([^/]+)\/checks\/([^/]+)$/;
const STATUS_UNPROCESSABLE = 422;
const FAST_TIMEOUT_S = 600;
const COMMIT_SHA = '89abcdef0123456789abcdef0123456789abcdef';
const FAILED_EXIT = 1;
const RUN_MS = 4200;
const SECOND_ATTEMPT = 2;

/** The plan a route names, as far as the checks routes read and change it. */
export interface CheckPlan {
  repo_key: string;
  check_setup?: PlanChecksView | undefined;
}

/** Finds a plan by id. */
export type FindPlan = (planId: string) => CheckPlan | undefined;

/** A refusal code the routes answer with, or 'invalid_body' for a body the contract rejects. */
type Refusal = 'plan_not_found' | 'check_unknown' | 'invalid_body';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The approval hash of a check the way the store builds it from its jsonb array. */
function approvalHash(check: Pick<CheckProposalView, 'tier' | 'command' | 'script_text'>): string {
  const fields = [check.tier, check.command, sha256(check.script_text), '', '', FAST_TIMEOUT_S];
  return sha256(`[${fields.map((f) => JSON.stringify(f)).join(', ')}]`);
}

const UNIT = { tier: 'fast' as const, command: 'pnpm test', script_text: 'vitest run' };
const COVERED = { ...UNIT, script_text: 'vitest run --coverage' };
const TYPES = { tier: 'fast' as const, command: 'tsc', script_text: '' };
const NO_FILTERS = { paths: [], affected_command: null, report_path: null };

function unitCheck(): RepoCheckView {
  return {
    ...UNIT,
    ...NO_FILTERS,
    id: 'unit',
    script_sha256: sha256(UNIT.script_text),
    approval_hash: approvalHash(UNIT),
    timeout_s: FAST_TIMEOUT_S,
    enabled: true,
    approved_at: FIXED_TIME,
    script_bound: true,
  };
}

/** A pending proposal: the changed script of `unit`, which replaces it, or an unbound `tsc`. */
function proposal(check: typeof UNIT, id: string, changed: boolean): CheckProposalView {
  const previous = changed ? { ...UNIT, script_bound: true } : null;
  return {
    ...check,
    ...NO_FILTERS,
    check_id: id,
    approval_hash: approvalHash(check),
    timeout_s: FAST_TIMEOUT_S,
    source: changed ? 'changed' : 'proposed',
    replaces: changed,
    previous,
    script_bound: changed,
    proposed_at: FIXED_TIME,
  };
}

/** One attempt of the `unit` check in the finished run; the second passes after a failure. */
function attempt(n: number): PlanChecksView['runs'][number]['results'][number] {
  const failed = n === 1;
  return {
    ...UNIT,
    check_id: 'unit',
    attempt: n,
    exit_code: failed ? FAILED_EXIT : 0,
    duration_ms: RUN_MS,
    timed_out: false,
    ran: true,
    flaky: !failed,
    script_changed: false,
    output_tail: failed ? '1 test failed' : '42 tests passed',
  };
}

/**
 * A fresh checks view of the seeded open plan: one approved fast check, a pending proposal that
 * replaces it with a changed script, a pending unbound proposal with no script, and one finished
 * run whose first attempt failed and whose second passed (flaky).
 * @returns the view.
 */
export function checkFixture(): PlanChecksView {
  return {
    repo_key: 'git.example.org/team/web',
    no_checks: false,
    approved: [unitCheck()],
    pending: [proposal(COVERED, 'unit', true), proposal(TYPES, 'types', false)],
    runs: [
      {
        id: fixtureId('verify', 1),
        kind: 'verify',
        scope: 'wave',
        wave: 1,
        commit_sha: COMMIT_SHA,
        state: 'passed',
        error: null,
        created_at: FIXED_TIME,
        finished_at: FIXED_TIME,
        results: [attempt(1), attempt(SECOND_ATTEMPT)],
      },
    ],
    health: { state: 'ok', slowest_tests: [], flaky_tests: [], flaky_checks: [], over_budget: [] },
  };
}

/** The proposal as the approved check it becomes. */
function approved(p: CheckProposalView): RepoCheckView {
  const { tier, command, script_text, paths, affected_command, report_path } = p;
  return {
    ...{ tier, command, script_text, paths, affected_command, report_path },
    id: p.check_id,
    script_sha256: sha256(script_text),
    approval_hash: p.approval_hash,
    timeout_s: p.timeout_s,
    enabled: true,
    approved_at: FIXED_TIME,
    script_bound: p.script_bound,
  };
}

function decide(view: PlanChecksView, raw: unknown): Refusal | null {
  const body = DecideChecksBody.safeParse(raw);
  if (!body.success) return 'invalid_body';
  const hashes = [...body.data.approve, ...body.data.reject];
  if (hashes.some((hash) => !view.pending.some((p) => p.approval_hash === hash))) {
    return 'check_unknown';
  }
  for (const p of view.pending.filter((x) => body.data.approve.includes(x.approval_hash))) {
    view.approved = [...view.approved.filter((c) => c.id !== p.check_id), approved(p)];
  }
  view.pending = view.pending.filter((p) => !hashes.includes(p.approval_hash));
  return null;
}

function patch(view: PlanChecksView, raw: unknown, checkId: string): Refusal | null {
  const body = SetCheckBody.safeParse(raw);
  if (!body.success) return 'invalid_body';
  const check = view.approved.find((c) => c.id === checkId);
  if (!check) return 'check_unknown';
  check.enabled = body.data.enabled ?? check.enabled;
  check.paths = body.data.paths ?? check.paths;
  return null;
}

function remove(view: PlanChecksView, _raw: unknown, checkId: string): Refusal | null {
  if (!view.approved.some((c) => c.id === checkId)) return 'check_unknown';
  view.approved = view.approved.filter((c) => c.id !== checkId);
  return null;
}

function setting(view: PlanChecksView, raw: unknown): Refusal | null {
  const body = SetRepoChecksBody.safeParse(raw);
  if (!body.success) return 'invalid_body';
  view.no_checks = body.data.no_checks;
  return null;
}

type Change = (view: PlanChecksView, raw: unknown, checkId: string) => Refusal | null;
const ROUTES: readonly (readonly [string, RegExp, Change])[] = [
  ['POST', DECISION_PATH, decide],
  ['PUT', SETTING_PATH, setting],
  ['PATCH', CHECK_PATH, patch],
  ['DELETE', CHECK_PATH, remove],
];

async function readJson(req: IncomingMessage): Promise<unknown> {
  try {
    return JSON.parse(await readBody(req)) as unknown;
  } catch {
    return undefined;
  }
}

/** Applies `change` to the plan's checks and answers the fresh view, or the refusal. */
async function apply(
  call: { req: IncomingMessage; res: ServerResponse; change: Change },
  plan: CheckPlan | undefined,
  checkId: string,
): Promise<void> {
  const { req, res, change } = call;
  const raw = await readJson(req);
  if (!plan) return sendJson(res, STATUS_NOT_FOUND, { code: 'plan_not_found' });
  const view = (plan.check_setup ??= {
    repo_key: plan.repo_key,
    no_checks: false,
    approved: [],
    pending: [],
    runs: [],
  });
  const refusal = change(view, raw, checkId);
  if (refusal === 'invalid_body') return sendJson(res, STATUS_UNPROCESSABLE, { code: refusal });
  if (refusal) return sendJson(res, STATUS_NOT_FOUND, { code: refusal });
  sendJson(res, STATUS_OK, view);
}

/**
 * Serves the four check routes like platform-api: POST /v1/plans/:id/checks/decision
 * {approve, reject}, PATCH and DELETE /v1/plans/:id/checks/:checkId and PUT
 * /v1/plans/:id/checks/setting {no_checks}. Each answers 200 with the plan's PlanChecksView after
 * changing it; 404 plan_not_found, or check_unknown for a hash that is not pending or a check
 * that is not approved; 422 invalid_body.
 * @param find - finds a plan by id.
 * @returns a handler that is true when the route belongs to the checks.
 */
export function handlePlanChecks(find: FindPlan): Handler {
  return (req, res, url) => {
    for (const [method, path, change] of ROUTES) {
      const hit = req.method === method ? path.exec(url.pathname) : null;
      if (!hit) continue;
      const [planId, checkId] = hit.slice(1).map((id) => decodeURIComponent(id));
      void apply({ req, res, change }, find(planId ?? ''), checkId ?? '');
      return true;
    }
    return false;
  };
}

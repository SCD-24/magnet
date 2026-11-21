import {
  ApprovePlanBody,
  ClearPlanRiskBody,
  type PlanDetail,
  type PlanList,
  type PlanListItem,
  type PlanNeeds,
  type PlanUserErrorCode,
} from '@magnet/api-contract/plan-view';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AGENT_A_ID, FIXED_TIME, fixtureId } from './ids.js';
import {
  STATUS_CONFLICT,
  STATUS_NOT_FOUND,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';
import { checkFixture, handlePlanChecks } from './planChecks.js';
import { gateFixture, handlePlanGate } from './planGate.js';
import { handlePlanStandards } from './planStandards.js';

const AGENT_PLANS_PATH = /^\/v1\/agents\/([^/]+)\/plans$/;
const PLAN_PATH = /^\/v1\/plans\/([^/]+)$/;
const APPROVE_PATH = /^\/v1\/plans\/([^/]+)\/approve$/;
const RISK_CLEAR_PATH = /^\/v1\/plans\/([^/]+)\/risk\/clear$/;
const FINDING_ACK_PATH = /^\/v1\/plans\/([^/]+)\/findings\/([^/]+)\/acknowledge$/;
const STATUS_UNPROCESSABLE = 422;
const SECOND = 2;

/** Id of the seeded open plan, which waits for approval. */
export const OPEN_PLAN_ID = fixtureId('plan', 1);
/** Id of the seeded shipped plan, which has an https pr_url. */
export const SHIPPED_PLAN_ID = fixtureId('plan', SECOND);
/** Thread the seeded open plan names. */
export const PLAN_THREAD_ID = fixtureId('planthrd', 1);

const BASE_SHA = '0123456789abcdef0123456789abcdef01234567';
const HEAD_SHA = '89abcdef0123456789abcdef0123456789abcdef';
const REVIEW_ID = fixtureId('review', 1);
const FINDING_ID = fixtureId('finding', 1);
const PR_NUMBER = 12;
/** Far enough ahead that the seeded follow-up never reads as ended. */
const FOLLOW_UP_ENDS_AT = '2099-01-01T00:00:00Z';
const USAGE = {
  rounds: 14,
  input_tokens: 182000,
  output_tokens: 9400,
  cache_read_tokens: 120000,
  cache_write_tokens: 30000,
};
const TEXTS = {
  request: 'Add a CSV export to the reports page.',
  goal: 'A user downloads the shown report rows as a CSV file.',
  out_of_scope: 'Other export formats.',
  assumptions: 'Reports hold at most a few thousand rows.',
  impact: 'The reports page and the reports API.',
};
const REPO = { repo_key: 'git.example.org/team/web', repo_label: 'team/web' };
const BASE = { base_ref: 'main', base_sha: BASE_SHA, branch: null };
const NO_PR = { pr_url: null, pr_number: null, pushed_sha: null };
const TIMES = { created_at: FIXED_TIME, updated_at: FIXED_TIME };
const REVIEW: PlanDetail['reviews'][number] = {
  id: REVIEW_ID,
  commit_sha: HEAD_SHA,
  base_sha: BASE_SHA,
  context: 'Wave 1',
  status: 'recorded',
  verdict: 'changes_requested',
  summary: 'The export ignores the active filter.',
  created_at: FIXED_TIME,
  recorded_at: FIXED_TIME,
};
const NO_ITEMS = { tasks: [], checks: [], reviews: [], findings: [], notes: [], map: null };

/** Plans by id, in the order they were seeded. */
let plans = new Map<string, PlanDetail>();
/** Sequence number of the last plan version handed out. */
let revision = 0;

/** A fresh plan version, so a version the user saw before a change is stale after it. */
function nextVersion(): string {
  revision += 1;
  return `rev-${revision}`;
}

/** Forgets every plan: no agent has any. */
export function resetPlans(): void {
  plans = new Map();
  revision = 0;
}

/** The fields both seeded plans share; an open plan of agent A with no items. */
function common(id: string): PlanDetail {
  return {
    id,
    agent_id: AGENT_A_ID,
    ...REPO,
    status: 'open',
    status_reason: null,
    question: null,
    ...TEXTS,
    ...BASE,
    risk: { deletes_data: false, changes_public_contract: false, changes_stored_format: false },
    approval_required: false,
    approved_at: null,
    ship_mode: 'pr',
    ...NO_PR,
    tainted: false,
    version: nextVersion(),
    needs: null,
    stalled: false,
    thread_ids: [],
    ...TIMES,
    ...NO_ITEMS,
    usage: USAGE,
  };
}

/** One task of the open plan. */
function task(id: string, wave: number, title: string): PlanDetail['tasks'][number] {
  return {
    id,
    wave,
    title,
    brief: `${title}.`,
    files: [`src/reports/${id}.ts`],
    shared_files: [],
    complexity: 'low',
    done_when: 'Its tests pass.',
    status: wave === 1 ? 'done' : 'open',
    block_reason: null,
    branch: null,
    verify_failures: 0,
  };
}

/** The open plan's recorded review and its blocking finding, closed and waiting for an ack. */
function review(): Pick<PlanDetail, 'reviews' | 'findings'> {
  const reviews = [{ ...REVIEW }];
  const finding = { id: FINDING_ID, review_id: REVIEW_ID, file: 'src/reports/csv.ts', line: 18 };
  const closed = { status: 'resolved' as const, fix_task_id: null, acked_at: null };
  const findings: PlanDetail['findings'] = [
    {
      ...finding,
      severity: 'blocking',
      text: 'Rows outside the active filter are exported.',
      ...closed,
      resolution_reason: 'The filter is applied before the export since task csv-rows.',
      ack_required: true,
    },
  ];
  return { reviews, findings };
}

/** The open plan's self-run check, note, decision and repo map. */
function records(): Pick<PlanDetail, 'checks' | 'notes' | 'map'> {
  const check = { id: fixtureId('check', 1), scope: 'wave' as const, wave: 1, at: FIXED_TIME };
  const note = { id: fixtureId('note', 1), at: FIXED_TIME };
  const ran = { commit_sha: HEAD_SHA, command: 'pnpm test', exit_code: 0, source: 'self' as const };
  return {
    checks: [{ ...check, ...ran, summary: '42 tests passed' }],
    notes: [
      { ...note, kind: 'note', decision_kind: null, text: 'The CSV uses a comma separator.' },
      {
        ...note,
        id: fixtureId('note', SECOND),
        kind: 'decision',
        decision_kind: 'design',
        text: 'Stream rows instead of building the file in memory.',
      },
    ],
    map: {
      text: 'src/reports: report page and API client',
      updated_at: FIXED_TIME,
      tainted: false,
    },
  };
}

/** The open plan: changes a public contract, so it waits for approval. */
function openPlan(): PlanDetail {
  const tasks = [
    task('csv-rows', 1, 'Build the CSV rows'),
    task('csv-route', 1, 'Add the export route'),
    task('csv-button', SECOND, 'Add the export button'),
  ];
  return {
    ...common(OPEN_PLAN_ID),
    branch: 'plan/csv-export',
    risk: { deletes_data: false, changes_public_contract: true, changes_stored_format: false },
    approval_required: true,
    thread_ids: [PLAN_THREAD_ID],
    tasks,
    ...review(),
    ...records(),
    check_setup: checkFixture(),
    ...gateFixture(),
    standards: null,
  };
}

/** The shipped plan, with its pull request. */
function shippedPlan(): PlanDetail {
  return {
    ...common(SHIPPED_PLAN_ID),
    status: 'shipped',
    stalled: null,
    branch: 'plan/print-styles',
    pr_url: `https://git.example.org/team/web/pull/${PR_NUMBER}`,
    pr_number: PR_NUMBER,
    pushed_sha: HEAD_SHA,
    pr: {
      state: 'open',
      ci_state: 'failed',
      head_sha: HEAD_SHA,
      summary: 'One check failed: the print stylesheet test. A reviewer asked for a rename.',
      checked_at: FIXED_TIME,
      follow_up: { enabled: true, ends_at: FOLLOW_UP_ENDS_AT },
    },
    tasks: [{ ...task('print-css', 1, 'Add print styles') }],
  };
}

/** Adds the two plans of agent A: one open that waits for approval and one shipped. */
export function seedPlans(): void {
  for (const plan of [openPlan(), shippedPlan()]) plans.set(plan.id, plan);
}

/** The stored plan with this id, which a seed may change in place. */
export const planOf = (id: string): PlanDetail | undefined => plans.get(id);

/** What the plan waits on from the user, by the contract's order. */
function needsOf(plan: PlanDetail): PlanNeeds | null {
  if (plan.status === 'needs_user') return 'answer';
  if (plan.approval_required && plan.approved_at === null) return 'approval';
  if (plan.check_setup?.pending.length && !closed(plan)) return 'checks';
  if (plan.findings.some((f) => f.ack_required && f.acked_at === null)) return 'acknowledgement';
  if (plan.gate?.state === 'needs_ack') return 'gate_ack';
  return null;
}

function detail(plan: PlanDetail): PlanDetail {
  return { ...plan, needs: needsOf(plan) };
}

function listItem(plan: PlanDetail): PlanListItem {
  const { id, agent_id, repo_label, status, stalled, question, thread_ids, updated_at } = plan;
  return {
    ...{ id, agent_id, repo_label, status, stalled, question, thread_ids, updated_at },
    needs: needsOf(plan),
    tasks_total: plan.tasks.length,
    tasks_done: plan.tasks.filter((t) => t.status === 'done').length,
  };
}

function list(agentId: string, thread: string | null): PlanList {
  const mine = [...plans.values()].filter(
    (p) => p.agent_id === agentId && (thread === null || p.thread_ids.includes(thread)),
  );
  return { plans: mine.map(listItem) };
}

/** A refusal code, 'invalid_body' for a body the contract rejects, or null once applied. */
type Outcome = PlanUserErrorCode | 'invalid_body' | null;

const REFUSAL_STATUS: Record<PlanUserErrorCode, number> = {
  plan_not_found: STATUS_NOT_FOUND,
  plan_finding_unknown: STATUS_NOT_FOUND,
  plan_not_open: STATUS_CONFLICT,
  plan_not_waiting: STATUS_CONFLICT,
  plan_changed: STATUS_CONFLICT,
  plan_invalid: STATUS_UNPROCESSABLE,
};

function closed(plan: PlanDetail): boolean {
  return plan.status === 'shipped' || plan.status === 'abandoned';
}

function approve(plan: PlanDetail, raw: unknown): Outcome {
  const body = ApprovePlanBody.safeParse(raw);
  if (!body.success) return 'invalid_body';
  if (closed(plan)) return 'plan_not_open';
  if (!plan.approval_required || plan.approved_at !== null) return 'plan_not_waiting';
  if (body.data.version !== plan.version) return 'plan_changed';
  plan.approved_at = FIXED_TIME;
  return null;
}

function clearRisk(plan: PlanDetail, raw: unknown): Outcome {
  const body = ClearPlanRiskBody.safeParse(raw);
  if (!body.success) return 'invalid_body';
  if (closed(plan)) return 'plan_not_open';
  if (body.data.flags.some((flag) => !plan.risk[flag])) return 'plan_not_waiting';
  if (body.data.version !== plan.version) return 'plan_changed';
  for (const flag of body.data.flags) plan.risk[flag] = false;
  plan.approval_required = Object.values(plan.risk).some(Boolean);
  if (!plan.approval_required) plan.approved_at = null;
  plan.version = nextVersion();
  return null;
}

function acknowledge(plan: PlanDetail, raw: unknown, findingId?: string): Outcome {
  const empty = typeof raw === 'object' && raw !== null && Object.keys(raw).length === 0;
  if (!empty || Array.isArray(raw)) return 'invalid_body';
  const finding = plan.findings.find((f) => f.id === findingId);
  if (!finding) return 'plan_finding_unknown';
  if (!finding.ack_required) return 'plan_not_waiting';
  finding.acked_at ??= FIXED_TIME;
  return null;
}

type Action = (plan: PlanDetail, raw: unknown, findingId?: string) => Outcome;
const ACTIONS: readonly (readonly [RegExp, Action])[] = [
  [APPROVE_PATH, approve],
  [RISK_CLEAR_PATH, clearRisk],
  [FINDING_ACK_PATH, acknowledge],
];

async function readJson(req: IncomingMessage): Promise<unknown> {
  try {
    return JSON.parse(await readBody(req)) as unknown;
  } catch {
    return undefined;
  }
}

/** Runs `action` on the plan `ids[0]` and answers its PlanDetail, or the refusal. */
async function act(req: IncomingMessage, res: ServerResponse, action: Action, ids: string[]) {
  const raw = await readJson(req);
  const plan = plans.get(ids[0] ?? '');
  const outcome = plan ? action(plan, raw, ids[1]) : 'plan_not_found';
  if (outcome === 'invalid_body') return sendJson(res, STATUS_UNPROCESSABLE, { code: outcome });
  if (outcome !== null) return sendJson(res, REFUSAL_STATUS[outcome], { code: outcome });
  sendJson(res, STATUS_OK, detail(plan as PlanDetail));
}

function getPlan(res: ServerResponse, planId: string): void {
  const plan = plans.get(planId);
  if (plan) sendJson(res, STATUS_OK, detail(plan));
  else sendJson(res, STATUS_NOT_FOUND, { code: 'plan_not_found' });
}

/** Serves the POST plan actions; false when no action path fits. */
function handleAction(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  for (const [path, action] of ACTIONS) {
    const hit = path.exec(pathname);
    if (!hit) continue;
    void act(
      req,
      res,
      action,
      hit.slice(1).map((id) => decodeURIComponent(id)),
    );
    return true;
  }
  return false;
}

const checkRoutes = handlePlanChecks((planId) => plans.get(planId));
const standardsRoutes = handlePlanStandards((id) => plans.get(id), detail);
const gateRoutes = handlePlanGate(
  (planId) => plans.get(planId),
  (agentId) => [...plans.values()].filter((plan) => plan.agent_id === agentId),
);

/**
 * Serves the Plan view like platform-api: GET /v1/agents/:id/plans[?thread=] (PlanList), GET
 * /v1/plans/:id and POST /v1/plans/:id/approve {version}, .../risk/clear {flags, version} and
 * .../findings/:fid/acknowledge {} (each 200 PlanDetail; 404 plan_not_found or
 * plan_finding_unknown; 409 plan_not_open, plan_not_waiting or plan_changed for a stale version;
 * 422 invalid_body), the four checks routes of planChecks.ts and the gate routes of planGate.ts. No plan exists until seedPlans
 * runs.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the plans.
 */
export const handlePlans: Handler = (req, res, url) => {
  const { pathname } = url;
  if (standardsRoutes(req, res, url)) return true;
  if (checkRoutes(req, res, url) || gateRoutes(req, res, url)) return true;
  const agent = AGENT_PLANS_PATH.exec(pathname);
  if (agent && req.method === 'GET') {
    const agentId = decodeURIComponent(agent[1] as string);
    sendJson(res, STATUS_OK, list(agentId, url.searchParams.get('thread')));
    return true;
  }
  const one = PLAN_PATH.exec(pathname);
  if (one && req.method === 'GET') {
    getPlan(res, decodeURIComponent(one[1] as string));
    return true;
  }
  return req.method === 'POST' && handleAction(req, res, pathname);
};

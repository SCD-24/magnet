import {
  PLAN_LIST_MAX,
  PLAN_THREAD_IDS_MAX,
  PLAN_VIEW_MAX_CHECKS,
} from '@magnet/api-contract/plan-view';
import type {
  PlanCheckView,
  PlanFindingView,
  PlanNoteView,
  PlanChecksView,
  PlanReviewView,
  PlanTaskView,
  PlanUsage,
} from '@magnet/api-contract/plan-view';
import {
  PLAN_MAX_FINDINGS,
  PLAN_MAX_NOTES,
  PLAN_MAX_REVIEWS,
  PLAN_MAX_TASKS,
} from '@magnet/api-contract/plan';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { loadPlanChecks, pendingCheckPlans } from './plan-checks-store.js';
import { NO_GATE_NEEDS, gateNeedsOf, loadPlanGate, pendingGatePlans } from './plan-gate-store.js';
import type { GateNeeds, PlanGates } from './plan-gate-store.js';
import { loadPlanPr } from './plan-pr-store.js';

export const UNFINISHED_TASK_STATUSES = [
  'queued',
  'running',
  'awaiting_approval',
  'awaiting_control',
  'awaiting_delegations',
] as const;

const THREAD_IDS_SQL = `ARRAY(SELECT x.thread_id FROM (
    SELECT e.payload->>'threadId' AS thread_id, max(l.created_at) AS at
    FROM runtime.plan_link l
    JOIN event_log.event e ON e.task_id = l.task_id AND e.type = 'task.created'
    WHERE l.plan_id = p.id AND l.role IN ('lead', 'continuation')
      AND e.payload->>'threadId' IS NOT NULL
    GROUP BY 1) x
  ORDER BY x.at DESC, x.thread_id DESC LIMIT ${String(PLAN_THREAD_IDS_MAX)}) AS thread_ids`;

const ACK_PENDING_SQL = `EXISTS (SELECT 1 FROM runtime.plan_finding f
    WHERE f.plan_id = p.id AND f.ack_required AND f.acked_at IS NULL) AS ack_pending`;

const LIST_SQL = `SELECT p.id, p.agent_id, p.repo_label, p.status, p.question,
    p.approval_required, p.approved_at, p.updated_at,
    (SELECT count(*)::int FROM runtime.plan_task t WHERE t.plan_id = p.id) AS tasks_total,
    (SELECT count(*)::int FROM runtime.plan_task t
      WHERE t.plan_id = p.id AND t.status = 'done') AS tasks_done,
    ${ACK_PENDING_SQL}, ${THREAD_IDS_SQL}
  FROM runtime.plan p
  WHERE p.agent_id = $1 AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM runtime.plan_link l
    JOIN event_log.event e ON e.task_id = l.task_id AND e.type = 'task.created'
    WHERE l.plan_id = p.id AND l.role IN ('lead', 'continuation')
      AND e.payload->>'threadId' = $3))
  ORDER BY p.updated_at DESC, p.id DESC LIMIT $2`;

const LIVE_SQL = `SELECT l.plan_id, count(*)::int AS n FROM runtime.plan_link l
  JOIN runtime.task t ON t.id = l.task_id
  WHERE l.plan_id = ANY($1::text[]) AND t.status = ANY($2::text[])
  GROUP BY l.plan_id`;

const PLAN_SQL = `SELECT p.id, p.agent_id, p.repo_key, p.repo_label, p.status, p.status_reason,
    p.question, p.request, p.goal, p.out_of_scope, p.assumptions, p.impact, p.base_ref, p.base_sha,
    p.branch, p.risk, p.approval_required, p.approved_at, p.ship_mode, p.pr_url, p.pr_number,
    p.pushed_sha, p.created_at, p.updated_at, runtime.plan_version(p.id) AS version,
    p.tainted
      OR EXISTS (SELECT 1 FROM runtime.plan_task x WHERE x.plan_id = p.id AND x.tainted)
      OR EXISTS (SELECT 1 FROM runtime.plan_check x WHERE x.plan_id = p.id AND x.tainted)
      OR EXISTS (SELECT 1 FROM runtime.plan_review x WHERE x.plan_id = p.id AND x.tainted)
      OR EXISTS (SELECT 1 FROM runtime.plan_finding x WHERE x.plan_id = p.id AND x.tainted)
      OR EXISTS (SELECT 1 FROM runtime.plan_note x WHERE x.plan_id = p.id AND x.tainted)
      AS tainted,
    ${ACK_PENDING_SQL}, ${THREAD_IDS_SQL}
  FROM runtime.plan p WHERE p.id = $1`;

const TASKS_SQL = `SELECT t.id, t.wave, t.title, t.brief, t.files, t.shared_files, t.complexity,
    t.done_when, t.status, t.block_reason, t.branch,
    (SELECT count(*)::int FROM runtime.plan_attempt a WHERE a.plan_id = t.plan_id
      AND a.task_id = t.id AND a.cause = 'verify_failed') AS verify_failures
  FROM runtime.plan_task t WHERE t.plan_id = $1
  ORDER BY t.wave, t.position, t.id LIMIT ${String(PLAN_MAX_TASKS)}`;

const CHECKS_SQL = `SELECT * FROM (SELECT c.id, c.scope, c.wave, c.commit_sha, c.command,
    c.exit_code, c.summary, c.source, c.at
  FROM runtime.plan_check c WHERE c.plan_id = $1
  ORDER BY c.at DESC, c.id DESC LIMIT ${String(PLAN_VIEW_MAX_CHECKS)}) c ORDER BY c.at, c.id`;

const REVIEWS_SQL = `SELECT r.id, r.commit_sha, r.base_sha, r.context, r.status, r.verdict,
    r.summary, r.created_at, r.recorded_at,
    EXISTS (SELECT 1 FROM runtime.sub_agent s
      WHERE s.id = r.sub_agent_id AND s.status = 'running') AS reviewer_running
  FROM runtime.plan_review r WHERE r.plan_id = $1
  ORDER BY r.created_at DESC, r.id DESC LIMIT ${String(PLAN_MAX_REVIEWS)}`;

const FINDINGS_SQL = `SELECT f.id, f.review_id, f.severity, f.file, f.line, f.text, f.status,
    f.resolution_reason, f.fix_task_id, f.ack_required, f.acked_at
  FROM runtime.plan_finding f WHERE f.plan_id = $1
  ORDER BY f.created_at, f.id LIMIT ${String(PLAN_MAX_FINDINGS)}`;

const NOTES_SQL = `SELECT * FROM (SELECT n.id, n.kind, n.decision_kind, n.text, n.at
  FROM runtime.plan_note n WHERE n.plan_id = $1
  ORDER BY n.at DESC, n.id DESC LIMIT ${String(PLAN_MAX_NOTES)}) n ORDER BY n.at, n.id`;

const MAP_SQL = `SELECT m.map AS text, m.updated_at, m.tainted FROM runtime.repo_map m
  WHERE m.agent_id = $1 AND m.repo_key = $2`;

const USAGE_SQL = `SELECT count(DISTINCT e.id)::int AS rounds,
    coalesce(sum((m.entry->>'inputTokens')::bigint), 0)::text AS input_tokens,
    coalesce(sum((m.entry->>'outputTokens')::bigint), 0)::text AS output_tokens,
    coalesce(sum((m.entry->>'cacheReadTokens')::bigint), 0)::text AS cache_read_tokens,
    coalesce(sum((m.entry->>'cacheWriteTokens')::bigint), 0)::text AS cache_write_tokens
  FROM event_log.event e
  CROSS JOIN LATERAL jsonb_array_elements(
    coalesce(
      nullif(CASE WHEN jsonb_typeof(e.payload->'byModel') = 'array'
                  THEN e.payload->'byModel' END, '[]'::jsonb),
      jsonb_build_array(e.payload))
  ) AS m(entry)
  WHERE e.type = 'step.model_call' AND e.task_id IN (
    SELECT l.task_id FROM runtime.plan_link l WHERE l.plan_id = $1
    UNION SELECT s.child_task_id FROM runtime.sub_agent s WHERE s.plan_id = $1)`;

type When = Date | string;

interface PlanNeedsFields extends GateNeeds {
  id: string;
  agent_id: string;
  status: string;
  question: string | null;
  approval_required: boolean;
  approved_at: When | null;
  updated_at: When;
  ack_pending: boolean;
  checks_pending: boolean;
  thread_ids: string[];
}

export interface PlanListRow extends PlanNeedsFields {
  repo_label: string;
  tasks_total: number;
  tasks_done: number;
  live_tasks: number;
}

export interface PlanDetailRow extends PlanNeedsFields {
  repo_key: string;
  repo_label: string;
  status_reason: string | null;
  request: string;
  goal: string;
  out_of_scope: string;
  assumptions: string;
  impact: string;
  base_ref: string | null;
  base_sha: string | null;
  branch: string | null;
  risk: Record<string, unknown>;
  ship_mode: string | null;
  pr_url: string | null;
  pr_number: number | null;
  pushed_sha: string | null;
  tainted: boolean;
  version: string;
  created_at: When;
}

export interface StoredPlan {
  plan: PlanDetailRow;
  tasks: PlanTaskView[];
  checks: PlanCheckView[];
  reviews: PlanReviewView[];
  findings: PlanFindingView[];
  notes: PlanNoteView[];
  map: { text: string; updated_at: string; tainted: boolean } | null;
  usage: PlanUsage;
  check_setup?: PlanChecksView;
  gates?: PlanGates;
  live_tasks: number;
}

type Row = Record<string, unknown>;
type Unread = 'checks_pending' | keyof GateNeeds;
type ListedRow = Omit<PlanListRow, 'live_tasks' | Unread>;

export function iso(value: When): string {
  return value instanceof Date ? value.toISOString() : value;
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value as When);
}

export async function liveTaskCount(
  client: pg.ClientBase,
  planIds: string[],
): Promise<Map<string, number>> {
  if (planIds.length === 0) return new Map();
  const res = await client.query<{ plan_id: string; n: number }>(LIVE_SQL, [
    planIds,
    [...UNFINISHED_TASK_STATUSES],
  ]);
  return new Map(res.rows.map((r) => [r.plan_id, r.n]));
}

export function listPlans(
  pool: pg.Pool,
  userId: string,
  agentId: string,
  threadId?: string,
  withChecks = false,
): Promise<PlanListRow[]> {
  return withUserContext(pool, userId, async (c) => {
    const params = [agentId, PLAN_LIST_MAX, threadId ?? null];
    const rows = (await c.query<ListedRow>(LIST_SQL, params)).rows;
    const ids = rows.map((r) => r.id);
    const live = await liveTaskCount(c, ids);
    const pending = withChecks ? await pendingCheckPlans(c, ids) : new Set<string>();
    const gates = withChecks ? await pendingGatePlans(c, ids) : new Map<string, GateNeeds>();
    return rows.map((r) => ({
      ...{ ...r, checks_pending: pending.has(r.id), ...(gates.get(r.id) ?? NO_GATE_NEEDS) },
      live_tasks: live.get(r.id) ?? 0,
    }));
  });
}

function toTask(r: Row): PlanTaskView {
  return { ...(r as unknown as PlanTaskView) };
}

function toCheck(r: Row): PlanCheckView {
  return { ...(r as unknown as PlanCheckView), at: iso(r['at'] as When) };
}

function toReview(r: Row): PlanReviewView {
  const { reviewer_running: running, ...rest } = r;
  const status = rest['status'] === 'running' && running !== true ? 'failed' : rest['status'];
  return {
    ...(rest as unknown as PlanReviewView),
    status: status as PlanReviewView['status'],
    created_at: iso(rest['created_at'] as When),
    recorded_at: isoOrNull(rest['recorded_at']),
  };
}

function toFinding(r: Row): PlanFindingView {
  return { ...(r as unknown as PlanFindingView), acked_at: isoOrNull(r['acked_at']) };
}

function toNote(r: Row): PlanNoteView {
  return { ...(r as unknown as PlanNoteView), at: iso(r['at'] as When) };
}

function toUsage(r: Row | undefined): PlanUsage {
  const n = (key: string): number => Number(r?.[key] ?? 0);
  return {
    rounds: n('rounds'),
    input_tokens: n('input_tokens'),
    output_tokens: n('output_tokens'),
    cache_read_tokens: n('cache_read_tokens'),
    cache_write_tokens: n('cache_write_tokens'),
  };
}

function toMap(r: Row | undefined): StoredPlan['map'] {
  if (r === undefined) return null;
  return {
    text: String(r['text']),
    updated_at: iso(r['updated_at'] as When),
    tainted: r['tainted'] === true,
  };
}

function readParts(check_setup?: PlanChecksView, gates?: PlanGates) {
  return {
    ...(check_setup === undefined ? {} : { check_setup }),
    ...(gates === undefined ? {} : { gates }),
  };
}

async function loadItems(
  c: pg.ClientBase,
  row: Omit<PlanDetailRow, Unread>,
  withChecks: boolean,
): Promise<StoredPlan> {
  const check_setup = withChecks ? await loadPlanChecks(c, row) : undefined;
  const gates = withChecks ? await loadPlanGate(c, row) : undefined;
  const checks_pending = (check_setup?.pending.length ?? 0) > 0;
  const plan = await loadPlanPr(c, { ...row, checks_pending, ...gateNeedsOf(gates, row.status) });
  const rows = async (sql: string, params: unknown[] = [plan.id]): Promise<Row[]> =>
    (await c.query<Row>(sql, params)).rows;
  const tasks = (await rows(TASKS_SQL)).map(toTask);
  const checks = (await rows(CHECKS_SQL)).map(toCheck);
  const reviews = (await rows(REVIEWS_SQL)).map(toReview);
  const findings = (await rows(FINDINGS_SQL)).map(toFinding);
  const notes = (await rows(NOTES_SQL)).map(toNote);
  const map = toMap((await rows(MAP_SQL, [plan.agent_id, plan.repo_key]))[0]);
  const usage = toUsage((await rows(USAGE_SQL))[0]);
  const live = (await liveTaskCount(c, [plan.id])).get(plan.id) ?? 0;
  const stored = { plan, tasks, checks, reviews, findings, notes, map, usage, live_tasks: live };
  return { ...stored, ...readParts(check_setup, gates) };
}

export function loadPlan(
  pool: pg.Pool,
  userId: string,
  planId: string,
  withChecks = false,
): Promise<StoredPlan | undefined> {
  return withUserContext(pool, userId, async (c) => {
    const plan = (await c.query<Omit<PlanDetailRow, Unread>>(PLAN_SQL, [planId])).rows[0];
    return plan === undefined ? undefined : loadItems(c, plan, withChecks);
  });
}

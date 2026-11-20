/**
 * The reads of a plan's ship gate: the stored gate result, the agent's two effective gate switches and the
 * pull-request step a plan could not take without the user. Every read runs on a client inside the
 * caller's user context (platform_api_plans for the runtime tables, platform_api_reader for
 * policy.pr_block_notice), so row-level security keeps it to the caller. Parameterised SQL only.
 */
import type { DevGateView, PlanGateView, PrBlockedView } from '@magnet/api-contract/plan-view';
import type pg from 'pg';
import { readDevSettings } from './development-store.js';

/** The plan fields {@link loadPlanGate} reads. */
export interface PlanGateKey {
  id: string;
  agent_id: string;
  repo_key: string;
  status: string;
}

/** The gate parts of a plan detail. */
export interface PlanGates {
  /** The stored gate, or null while the plan has none. */
  gate: PlanGateView | null;
  /** The agent's effective gate switches: its own value, else the user's, else false. */
  dev_gate: DevGateView;
  /** The newest pull-request step held back, only for a plan that is ready to ship. */
  pr_blocked: PrBlockedView | null;
}

/** What a plan waits on from the user, as far as the gate is concerned. */
export interface GateNeeds {
  /** The gate waits for the user's acknowledgement. */
  gate_waiting: boolean;
  /** A pull-request step of a ready-to-ship plan was held back lately. */
  pr_held: boolean;
}

/** The needs of a plan whose gate is not read. */
export const NO_GATE_NEEDS: GateNeeds = { gate_waiting: false, pr_held: false };

/** The plan statuses in which a stored pass is still current. */
const GATE_CURRENT_STATUSES: readonly string[] = ['ready_to_ship', 'shipped'];
const READY_STATUS = 'ready_to_ship';
/** The plan statuses whose gate plan_gate_ack refuses to acknowledge. */
const CLOSED_STATUSES: readonly string[] = ['shipped', 'abandoned'];

/** How long a block notice stays on a plan. */
const NOTICE_WINDOW_SQL = "interval '7 days'";

/** $1 plan, $2 agent: the gate with whether the agent's switch requires it. */
const GATE_SQL = `SELECT g.commit_sha, g.state, g.remote_base_sha, g.clauses, g.check_files,
    g.computed_at, g.acked_at,
    coalesce(runtime.dev_settings_for($2, NULL) -> 'require_gate' -> 'value' = 'true'::jsonb,
      false) AS required
  FROM runtime.plan_gate g WHERE g.plan_id = $1`;

/** $1 agent, $2 repo key: the newest notice of the agent for no repository or this one. */
const NOTICE_SQL = `SELECT n.role, n.reason, n.at FROM policy.pr_block_notice n
  WHERE n.agent_id = $1 AND n.at > now() - ${NOTICE_WINDOW_SQL}
    AND (n.repo_key IS NULL OR n.repo_key = $2)
  ORDER BY n.at DESC, n.id DESC LIMIT 1`;

/** $1 plan ids: per plan, whether its gate waits and whether a block notice holds it. */
const NEEDS_SQL = `SELECT p.id,
    EXISTS (SELECT 1 FROM runtime.plan_gate g
      WHERE g.plan_id = p.id AND g.state = 'needs_ack'
        AND p.status NOT IN ('shipped', 'abandoned')) AS gate_waiting,
    p.status = '${READY_STATUS}' AND EXISTS (SELECT 1 FROM policy.pr_block_notice n
      WHERE n.agent_id = p.agent_id AND n.at > now() - ${NOTICE_WINDOW_SQL}
        AND (n.repo_key IS NULL OR n.repo_key = p.repo_key)) AS pr_held
  FROM runtime.plan p WHERE p.id = ANY($1::text[])`;

type Row = Record<string, unknown>;

/** A timestamp as an ISO string. */
function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

/** The gate row as the view has it; a stored pass of a plan not ready to ship is stale. */
function toGate(r: Row, status: string): PlanGateView {
  const stale = r['state'] === 'passed' && !GATE_CURRENT_STATUSES.includes(status);
  return {
    commit_sha: r['commit_sha'] as string,
    state: stale ? 'stale' : (r['state'] as PlanGateView['state']),
    required: r['required'] === true,
    remote_base_sha: (r['remote_base_sha'] as string | null) ?? null,
    clauses: r['clauses'] as PlanGateView['clauses'],
    check_files: r['check_files'] as PlanGateView['check_files'],
    computed_at: iso(r['computed_at']),
    acked_at: r['acked_at'] === null ? null : iso(r['acked_at']),
  };
}

/** The notice row as the view has it. */
function toNotice(r: Row | undefined): PrBlockedView | null {
  if (r === undefined) return null;
  return {
    role: r['role'] as PrBlockedView['role'],
    reason: String(r['reason']),
    at: iso(r['at']),
  };
}

/**
 * The agent's effective gate switches: the agent row, else the user row, else false.
 * @param c - a client inside the caller's user context.
 * @param agentId - the agent.
 * @returns both switches.
 */
export async function loadDevGate(c: pg.ClientBase, agentId: string): Promise<DevGateView> {
  const { values } = await readDevSettings(c, agentId, null);
  return {
    require_gate: values.require_gate?.value === true,
    force_with_lease: values.force_with_lease?.value === true,
  };
}

/**
 * The gate parts of one plan.
 * @param c - a client inside the caller's user context.
 * @param row - the plan's id, agent, repository key and status.
 */
export async function loadPlanGate(c: pg.ClientBase, row: PlanGateKey): Promise<PlanGates> {
  const gateRow = (await c.query<Row>(GATE_SQL, [row.id, row.agent_id])).rows[0];
  const dev_gate = await loadDevGate(c, row.agent_id);
  const ready = row.status === READY_STATUS;
  const notice = ready
    ? (await c.query<Row>(NOTICE_SQL, [row.agent_id, row.repo_key])).rows[0]
    : undefined;
  const gate = gateRow === undefined ? null : toGate(gateRow, row.status);
  return { gate, dev_gate, pr_blocked: toNotice(notice) };
}

/**
 * What the gate part of a plan detail says the plan waits on. Pure. A gate of a shipped or
 * abandoned plan cannot be acknowledged, so it does not wait.
 */
export function gateNeedsOf(gates: PlanGates | undefined, status: string): GateNeeds {
  if (gates === undefined) return NO_GATE_NEEDS;
  const open = !CLOSED_STATUSES.includes(status);
  return {
    gate_waiting: open && gates.gate?.state === 'needs_ack',
    pr_held: gates.pr_blocked !== null,
  };
}

/**
 * What the gate makes each of the plans wait on, in one query.
 * @param c - a client inside the caller's user context.
 * @param planIds - the plans.
 * @returns plan id to needs; every plan asked for that exists is present.
 */
export async function pendingGatePlans(
  c: pg.ClientBase,
  planIds: string[],
): Promise<Map<string, GateNeeds>> {
  if (planIds.length === 0) return new Map();
  const res = await c.query<GateNeeds & { id: string }>(NEEDS_SQL, [planIds]);
  return new Map(res.rows.map((r) => [r.id, { gate_waiting: r.gate_waiting, pr_held: r.pr_held }]));
}

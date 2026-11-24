import type { IncomingMessage, ServerResponse } from 'node:http';
import { AGENT_BUDGET_DEFAULT_TIMEZONE, PutAgentBudget } from '@magnet/api-contract';
import type { AgentBudget } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { deploymentOf, resolveDefaultLimits } from './agent-budget-default.js';
import type { AgentBudgetDefaultDeps, BudgetLimits } from './agent-budget-default.js';
import { AGENT_USAGE_PATH, handleAgentUsage, isOwnAgent } from './agent-usage.js';
import type { AgentUsageDeps } from './agent-usage.js';
import { sendUpstreamError } from './upstream-errors.js';
import { parseBody } from './validation.js';

/** Path of the per-agent budget endpoint (GET, PUT, DELETE); capture 1 is the agent id. */
export const AGENT_BUDGET_PATH = /^\/v1\/agents\/([^/]+)\/budget$/;

/**
 * Dependencies of the agent budget endpoint: the same pool, registry client and clock as usage,
 * plus the deployment default limits.
 */
export type AgentBudgetDeps = AgentUsageDeps & Pick<AgentBudgetDefaultDeps, 'deploymentBudget'>;

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const MAX_BODY_BYTES = 1024;
/** Postgres insufficient_privilege, which a failed RLS WITH CHECK raises. */
const PG_INSUFFICIENT_PRIVILEGE = '42501';
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * Whether a request is the budget route.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isAgentBudgetRoute(method: string | undefined, path: string): boolean {
  return (
    (method === 'GET' || method === 'PUT' || method === 'DELETE') && AGENT_BUDGET_PATH.test(path)
  );
}

interface BudgetRow {
  daily_usd_micros: string | null;
  monthly_usd_micros: string | null;
  timezone: string;
  version: number;
}

interface SpendRow {
  spent: string;
  estimated: string;
  complete: boolean;
}

const BUDGET_SQL = `SELECT daily_usd_micros::text, monthly_usd_micros::text, timezone, version
  FROM runtime.agent_budget WHERE user_id = $1 AND agent_id = $2`;

/**
 * Spend of an agent's step.model_call events in the period ($2: 'day' | 'month') containing $4 in
 * zone $3, from the function the Agent Worker enforces budgets with, so both always agree. It
 * filters by the `app.user_id` of the surrounding user context.
 */
const SPEND_SQL = `SELECT spent::text, estimated::text, complete
  FROM usage.agent_period_spend($1, $2, $3, $4)`;

const PERIOD_DAY = 'day';
const PERIOD_MONTH = 'month';

const ZONE_SQL = 'SELECT 1 FROM pg_timezone_names WHERE name = $1';

const UPSERT_SQL = `INSERT INTO runtime.agent_budget (user_id, agent_id, daily_usd_micros, monthly_usd_micros, timezone)
  VALUES ($1, $2, $3, $4, $5) ON CONFLICT (agent_id) DO NOTHING RETURNING version`;
const UPDATE_SQL = `UPDATE runtime.agent_budget
  SET daily_usd_micros = $3, monthly_usd_micros = $4, timezone = $5, version = version + 1, updated_at = now()
  WHERE user_id = $1 AND agent_id = $2 AND version = $6 RETURNING version`;

const DELETE_SQL = 'DELETE FROM runtime.agent_budget WHERE user_id = $1 AND agent_id = $2';

const toNumber = (v: string | null): number | null => (v === null ? null : Number(v));

/** Where a read budget's limits come from: the clock and the deployment default. */
interface ReadContext {
  nowMs: number;
  deployment: BudgetLimits;
}

const readContext = (deps: AgentBudgetDeps): ReadContext => ({
  nowMs: (deps.now ?? Date.now)(),
  deployment: deploymentOf(deps),
});

type Spend = Omit<
  AgentBudget,
  'daily_usd_micros' | 'monthly_usd_micros' | 'source' | 'effective' | 'timezone' | 'version'
>;

/** The agent's spend today and this month in `timezone`. */
async function readSpend(
  c: pg.PoolClient,
  agentId: string,
  timezone: string,
  nowMs: number,
): Promise<Spend> {
  const period = async (name: string): Promise<SpendRow> =>
    (await c.query<SpendRow>(SPEND_SQL, [agentId, name, timezone, new Date(nowMs)]))
      .rows[0] as SpendRow;
  const today = await period(PERIOD_DAY);
  const month = await period(PERIOD_MONTH);
  return {
    spent_today_usd_micros: Number(today.spent),
    spent_month_usd_micros: Number(month.spent),
    estimated_today_usd_micros: Number(today.estimated),
    estimated_month_usd_micros: Number(month.estimated),
    cost_complete: today.complete && month.complete,
  };
}

/**
 * Read the budget row (null limits, `UTC`, version 0 when never saved), the limits in force
 * (the row's, else the caller's saved default, else the deployment default) and the spend in
 * its timezone.
 */
async function readBudget(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
  at: ReadContext,
): Promise<AgentBudget> {
  const saved = (await c.query<BudgetRow>(BUDGET_SQL, [userId, agentId])).rows[0];
  const timezone = saved?.timezone ?? AGENT_BUDGET_DEFAULT_TIMEZONE;
  const own = {
    daily_usd_micros: toNumber(saved?.daily_usd_micros ?? null),
    monthly_usd_micros: toNumber(saved?.monthly_usd_micros ?? null),
  };
  const limits =
    saved === undefined
      ? await resolveDefaultLimits(c, userId, at.deployment)
      : { source: 'agent' as const, effective: own };
  const spend = await readSpend(c, agentId, timezone, at.nowMs);
  return { ...own, ...limits, timezone, version: saved?.version ?? 0, ...spend };
}

/** The validated PUT body, or undefined after answering 400 / 413. */
async function parsePut(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<PutAgentBudget | undefined> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  return parseBody(PutAgentBudget, raw, res);
}

type SaveOutcome = 'saved' | 'stale' | 'bad_zone' | 'not_found';

/** Insert (version 0) or update (matching version) the row; RLS scopes it to the caller. */
async function save(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
  input: PutAgentBudget,
): Promise<SaveOutcome> {
  if ((await c.query(ZONE_SQL, [input.timezone])).rowCount === 0) return 'bad_zone';
  const values = [input.daily_usd_micros, input.monthly_usd_micros, input.timezone];
  const res =
    input.expected_version === 0
      ? await c.query(UPSERT_SQL, [userId, agentId, ...values])
      : await c.query(UPDATE_SQL, [userId, agentId, ...values, input.expected_version]);
  return (res.rowCount ?? 0) > 0 ? 'saved' : 'stale';
}

/** Answer a PUT from how the save went; `budget` is the stored budget after it. */
function replyToPut(res: ServerResponse, outcome: SaveOutcome, budget: AgentBudget): void {
  if (outcome === 'saved') return sendJson(res, HTTP_OK, budget);
  if (outcome === 'bad_zone') {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_body', 'invalid fields: timezone');
  }
  const message = 'the budget changed; reload it';
  sendError(res, HTTP_CONFLICT, 'version_conflict', message, { budget });
}

async function put(
  deps: AgentBudgetDeps,
  userId: string,
  agentId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const input = await parsePut(req, res);
  if (input === undefined) return;
  const at = readContext(deps);
  try {
    const out = await withUserContext(deps.pool, userId, async (c) => {
      const outcome = await save(c, userId, agentId, input);
      return { outcome, budget: await readBudget(c, userId, agentId, at) };
    });
    replyToPut(res, out.outcome, out.budget);
  } catch (err) {
    // The row-level WITH CHECK refuses a budget for an agent the caller does not own.
    if (err instanceof Error && (err as { code?: string }).code === PG_INSUFFICIENT_PRIVILEGE) {
      return sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
    }
    throw err;
  }
}

async function get(
  deps: AgentBudgetDeps,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<void> {
  const at = readContext(deps);
  const budget = await withUserContext(deps.pool, userId, (c) =>
    readBudget(c, userId, agentId, at),
  );
  sendJson(res, HTTP_OK, budget);
}

/** Remove the agent's own budget row so its default applies again (204, also when none). */
async function remove(
  deps: AgentBudgetDeps,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<void> {
  await withUserContext(deps.pool, userId, (c) => c.query(DELETE_SQL, [userId, agentId]));
  res.writeHead(HTTP_NO_CONTENT).end();
}

/**
 * Handle `GET`, `PUT` and `DELETE /v1/agents/:id/budget`: the agent's daily and monthly spend
 * limits with what it has spent today and this month (summed from its step.model_call events in
 * the budget's timezone). A never-saved budget reads as null limits, `UTC`, version 0; `source`
 * and `effective` report the limits in force: the agent's own row, else the caller's saved default
 * budget, else the deployment default (`none` when that has no limit). PUT replaces both limits
 * and the timezone under optimistic versioning: 200 with the saved budget, 400 for bad values or
 * an unknown zone, 409 `version_conflict` (carrying the current budget) for a stale
 * `expected_version`. DELETE removes the agent's own budget so its default applies (204). All
 * answer 404 for an unknown agent or one owned by another user.
 * @param deps - pool, registry client and clock.
 * @param userId - authenticated caller.
 * @param path - request path.
 * @param req - request (a PUT carries the JSON body).
 * @param res - response.
 */
export async function handleAgentBudget(
  deps: AgentBudgetDeps,
  userId: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const agentId = AGENT_BUDGET_PATH.exec(path)?.[1] ?? '';
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  let own: boolean;
  try {
    own = await isOwnAgent(deps, userId, agentId);
  } catch (err) {
    return sendUpstreamError(res, err, 'registry_unavailable');
  }
  if (!own) return sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
  if (req.method === 'PUT') return put(deps, userId, agentId, req, res);
  if (req.method === 'DELETE') return remove(deps, userId, agentId, res);
  return get(deps, userId, agentId, res);
}

/**
 * Route an agent's spend endpoints: `GET /v1/agents/:id/usage` and
 * `GET|PUT|DELETE /v1/agents/:id/budget`.
 * @param deps - pool, registry client and clock.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param q - query string.
 * @param res - response.
 * @returns the handler's promise, or null when the path is neither endpoint.
 */
export function dispatchAgentSpend(
  deps: AgentBudgetDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> | null {
  const usage = AGENT_USAGE_PATH.exec(path);
  if (usage !== null) return handleAgentUsage(deps, userId, usage[1] ?? '', q, res);
  if (!isAgentBudgetRoute(req.method, path)) return null;
  return handleAgentBudget(deps, userId, path, req, res);
}

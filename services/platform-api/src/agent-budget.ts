import type { IncomingMessage, ServerResponse } from 'node:http';
import { AGENT_BUDGET_DEFAULT_TIMEZONE, PutAgentBudget } from '@magnet/api-contract';
import type { AgentBudget } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { AGENT_USAGE_PATH, handleAgentUsage, isOwnAgent } from './agent-usage.js';
import type { AgentUsageDeps } from './agent-usage.js';
import { sendUpstreamError } from './upstream-errors.js';

/** Path of the per-agent budget endpoint (GET, PUT); capture 1 is the agent id. */
export const AGENT_BUDGET_PATH = /^\/v1\/agents\/([^/]+)\/budget$/;

/** Dependencies of the agent budget endpoint: the same pool, registry client and clock as usage. */
export type AgentBudgetDeps = AgentUsageDeps;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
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
  return (method === 'GET' || method === 'PUT') && AGENT_BUDGET_PATH.test(path);
}

interface BudgetRow {
  daily_usd_micros: string | null;
  monthly_usd_micros: string | null;
  timezone: string;
  version: number;
}

interface SpendRow {
  today: string;
  month: string;
  complete: boolean;
}

const BUDGET_SQL = `SELECT daily_usd_micros::text, monthly_usd_micros::text, timezone, version
  FROM runtime.agent_budget WHERE user_id = $1 AND agent_id = $2`;

/**
 * Spend of step.model_call events since the start of the day ($4 in zone $3) and of the month,
 * under the (user_id, agent_id, type, occurred_at) index. A call without `pricingKnown: true`
 * makes the sums floors (`complete` false); unpriced calls carry no cost and add 0.
 */
const SPEND_SQL = `WITH b AS (
    SELECT date_trunc('day', $4::timestamptz AT TIME ZONE $3::text) AT TIME ZONE $3::text AS day_start,
      date_trunc('month', $4::timestamptz AT TIME ZONE $3::text) AT TIME ZONE $3::text AS month_start)
  SELECT coalesce(sum((e.payload->>'costUsdMicros')::bigint) FILTER (WHERE e.occurred_at >= b.day_start), 0)::text AS today,
    coalesce(sum((e.payload->>'costUsdMicros')::bigint), 0)::text AS month,
    coalesce(bool_and(coalesce((e.payload->>'pricingKnown')::boolean, false)), true) AS complete
  FROM b CROSS JOIN event_log.event e
  WHERE e.user_id = $1 AND e.agent_id = $2 AND e.type = 'step.model_call'
    AND e.occurred_at >= b.month_start`;

const ZONE_SQL = 'SELECT 1 FROM pg_timezone_names WHERE name = $1';

const UPSERT_SQL = `INSERT INTO runtime.agent_budget (user_id, agent_id, daily_usd_micros, monthly_usd_micros, timezone)
  VALUES ($1, $2, $3, $4, $5) ON CONFLICT (agent_id) DO NOTHING RETURNING version`;
const UPDATE_SQL = `UPDATE runtime.agent_budget
  SET daily_usd_micros = $3, monthly_usd_micros = $4, timezone = $5, version = version + 1, updated_at = now()
  WHERE user_id = $1 AND agent_id = $2 AND version = $6 RETURNING version`;

const toNumber = (v: string | null): number | null => (v === null ? null : Number(v));

/** Read the budget row (defaults when never saved) and the spend in its timezone. */
async function readBudget(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
  nowMs: number,
): Promise<AgentBudget> {
  const saved = (await c.query<BudgetRow>(BUDGET_SQL, [userId, agentId])).rows[0];
  const timezone = saved?.timezone ?? AGENT_BUDGET_DEFAULT_TIMEZONE;
  const spend = await c.query<SpendRow>(SPEND_SQL, [userId, agentId, timezone, new Date(nowMs)]);
  const row = spend.rows[0] as SpendRow;
  return {
    daily_usd_micros: toNumber(saved?.daily_usd_micros ?? null),
    monthly_usd_micros: toNumber(saved?.monthly_usd_micros ?? null),
    timezone,
    version: saved?.version ?? 0,
    spent_today_usd_micros: Number(row.today),
    spent_month_usd_micros: Number(row.month),
    cost_complete: row.complete,
  };
}

async function readBody(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (!(err instanceof BodyTooLargeError)) return undefined;
    sendError(res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
    return null;
  }
}

/** The validated PUT body, or undefined after answering 400 / 413. */
async function parsePut(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<PutAgentBudget | undefined> {
  const raw = await readBody(req, res);
  if (raw === null) return undefined;
  const parsed = PutAgentBudget.safeParse(raw);
  if (parsed.success) return parsed.data;
  const fields = parsed.error.issues.flatMap((i) =>
    i.code === 'unrecognized_keys' ? i.keys : i.path.map(String),
  );
  const detail = fields.length > 0 ? [...new Set(fields)].join(', ') : 'body';
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
  return undefined;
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
  const nowMs = (deps.now ?? Date.now)();
  try {
    const out = await withUserContext(deps.pool, userId, async (c) => {
      const outcome = await save(c, userId, agentId, input);
      return { outcome, budget: await readBudget(c, userId, agentId, nowMs) };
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

/**
 * Handle `GET` and `PUT /v1/agents/:id/budget`: the agent's daily and monthly spend limits with
 * what it has spent today and this month (summed from its step.model_call events in the budget's
 * timezone). A never-saved budget reads as unlimited, `UTC`, version 0. PUT replaces both limits
 * and the timezone under optimistic versioning: 200 with the saved budget, 400 for bad values or
 * an unknown zone, 409 `version_conflict` (carrying the current budget) for a stale
 * `expected_version`. Both answer 404 for an unknown agent or one owned by another user.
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
  const nowMs = (deps.now ?? Date.now)();
  const budget = await withUserContext(deps.pool, userId, (c) =>
    readBudget(c, userId, agentId, nowMs),
  );
  sendJson(res, HTTP_OK, budget);
}

/**
 * Route an agent's spend endpoints: `GET /v1/agents/:id/usage` and `GET|PUT /v1/agents/:id/budget`.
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

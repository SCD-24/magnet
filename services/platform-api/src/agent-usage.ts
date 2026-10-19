import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  AGENT_USAGE_DEFAULT_DAYS,
  AGENT_USAGE_MAX_DAYS,
  AgentUsageQuery,
} from '@magnet/api-contract';
import type { AgentUsage, AgentUsageModel, AgentUsageTotals } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import type { Agents } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { sendUpstreamError } from './upstream-errors.js';

/** Path of the per-agent usage endpoint; capture 1 is the agent id. */
export const AGENT_USAGE_PATH = /^\/v1\/agents\/([^/]+)\/usage$/;

/** Dependencies of the agent usage endpoint. */
export interface AgentUsageDeps {
  pool: pg.Pool;
  agents: Client<typeof Agents>;
  /** Clock in epoch milliseconds (tests). */
  now?: (() => number) | undefined;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const MS_PER_DAY = 86_400_000;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** Result of {@link resolveUsageRange}: a validated window or the message of a 400. */
export type UsageRange = { from: Date; to: Date } | { error: string };

/**
 * Validate the query and resolve the half-open window `[from, to)`: `to` defaults to now, `from`
 * to 30 days before `to`; the window must be positive and at most 93 days.
 * @param params - the raw query parameters.
 * @param nowMs - the current time in epoch milliseconds.
 */
export function resolveUsageRange(params: URLSearchParams, nowMs: number): UsageRange {
  const parsed = AgentUsageQuery.safeParse(Object.fromEntries(params));
  if (!parsed.success) {
    const bad = parsed.error.issues.map((i) => i.path.join('.') || 'query').join(', ');
    return { error: `invalid query parameters: ${bad}` };
  }
  const { from, to } = parsed.data;
  const end = to === undefined ? new Date(nowMs) : new Date(to);
  const start =
    from === undefined
      ? new Date(end.getTime() - AGENT_USAGE_DEFAULT_DAYS * MS_PER_DAY)
      : new Date(from);
  if (Number.isNaN(end.getTime()) || Number.isNaN(start.getTime())) {
    return { error: 'invalid query parameters: from, to' };
  }
  if (start.getTime() >= end.getTime()) return { error: 'from must be before to' };
  if (end.getTime() - start.getTime() > AGENT_USAGE_MAX_DAYS * MS_PER_DAY) {
    return { error: `range must not exceed ${String(AGENT_USAGE_MAX_DAYS)} days` };
  }
  return { from: start, to: end };
}

/** Aggregates per provider and model; sums arrive as strings (bigint) and are converted by {@link toModel}. */
interface UsageRow {
  provider: string;
  model: string;
  calls: number;
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_tokens: string;
  cost_usd_micros: string;
  cost_complete: boolean;
}

/**
 * Sums step.model_call summaries per (provider, model). Payload fields are written by the Agent
 * Worker (camelCase). Each event expands to its `byModel` entries (each with its own provider
 * call count); an event without them, written before they existed, is one entry of its own
 * model and provider counted as 1 call. An entry without `pricingKnown: true` makes the row's
 * cost a floor.
 */
export const USAGE_SQL = `SELECT coalesce(m.entry->>'provider', '') AS provider,
    coalesce(m.entry->>'model', 'unknown') AS model,
    coalesce(sum(coalesce((m.entry->>'calls')::int, 1)), 0)::int AS calls,
    coalesce(sum((m.entry->>'inputTokens')::bigint), 0)::text AS input_tokens,
    coalesce(sum((m.entry->>'outputTokens')::bigint), 0)::text AS output_tokens,
    coalesce(sum((m.entry->>'cacheReadTokens')::bigint), 0)::text AS cache_read_tokens,
    coalesce(sum((m.entry->>'cacheWriteTokens')::bigint), 0)::text AS cache_write_tokens,
    coalesce(sum((m.entry->>'costUsdMicros')::bigint), 0)::text AS cost_usd_micros,
    bool_and(coalesce((m.entry->>'pricingKnown')::boolean, false)) AS cost_complete
  FROM event_log.event e
  CROSS JOIN LATERAL jsonb_array_elements(
    coalesce(
      nullif(CASE WHEN jsonb_typeof(e.payload->'byModel') = 'array'
                  THEN e.payload->'byModel' END, '[]'::jsonb),
      jsonb_build_array(e.payload || '{"calls":1}'::jsonb))
  ) AS m(entry)
  WHERE e.user_id = $1 AND e.agent_id = $2 AND e.type = 'step.model_call'
    AND e.occurred_at >= $3 AND e.occurred_at < $4
  GROUP BY 1, 2 ORDER BY 1, 2`;

function toModel(r: UsageRow): AgentUsageModel {
  return {
    provider: r.provider,
    model: r.model,
    calls: r.calls,
    input_tokens: Number(r.input_tokens),
    output_tokens: Number(r.output_tokens),
    cache_read_tokens: Number(r.cache_read_tokens),
    cache_write_tokens: Number(r.cache_write_tokens),
    cost_usd_micros: Number(r.cost_usd_micros),
    cost_complete: r.cost_complete,
  };
}

/**
 * Sum per-(provider, model) rows into the totals; cost is complete only when every model's is (vacuously
 * true with no calls).
 * @param models - per-model usage.
 */
export function sumTotals(models: AgentUsageModel[]): AgentUsageTotals {
  const total: AgentUsageTotals = {
    calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd_micros: 0,
    cost_complete: true,
  };
  for (const m of models) {
    total.calls += m.calls;
    total.input_tokens += m.input_tokens;
    total.output_tokens += m.output_tokens;
    total.cache_read_tokens += m.cache_read_tokens;
    total.cache_write_tokens += m.cache_write_tokens;
    total.cost_usd_micros += m.cost_usd_micros;
    total.cost_complete &&= m.cost_complete;
  }
  return total;
}

/**
 * Aggregate an agent's step.model_call events in `[from, to)` under the user's RLS context.
 * @param pool - connection pool (platform_api_reader).
 * @param userId - tenant ULID.
 * @param agentId - agent ULID.
 * @param range - the window.
 */
export async function queryAgentUsage(
  pool: pg.Pool,
  userId: string,
  agentId: string,
  range: { from: Date; to: Date },
): Promise<AgentUsage> {
  const res = await withUserContext(pool, userId, (c) =>
    c.query<UsageRow>(USAGE_SQL, [userId, agentId, range.from, range.to]),
  );
  const by_model = res.rows.map(toModel);
  return {
    agent_id: agentId,
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    totals: sumTotals(by_model),
    by_model,
  };
}

/**
 * The agent is the caller's own iff the registry returns it (others' agents are NotFound).
 * @param deps - registry agents client.
 * @param userId - authenticated caller.
 * @param agentId - agent ULID.
 */
export async function isOwnAgent(
  deps: AgentUsageDeps,
  userId: string,
  agentId: string,
): Promise<boolean> {
  try {
    await deps.agents.getAgent({ userId, agentId });
    return true;
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) return false;
    throw err;
  }
}

/**
 * Handle GET /v1/agents/:id/usage: tokens and cost by provider and model for one of the caller's agents.
 * 400 for a bad id or window, 404 for an unknown agent or one owned by another user.
 * @param deps - pool and registry agents client.
 * @param userId - authenticated caller.
 * @param agentId - agent id from the path.
 * @param q - query string: from, to.
 * @param res - response.
 */
export async function handleAgentUsage(
  deps: AgentUsageDeps,
  userId: string,
  agentId: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  const range = resolveUsageRange(q, (deps.now ?? Date.now)());
  if ('error' in range) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_argument', range.error);
  }
  let own: boolean;
  try {
    own = await isOwnAgent(deps, userId, agentId);
  } catch (err) {
    return sendUpstreamError(res, err, 'registry_unavailable');
  }
  if (!own) return sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
  sendJson(res, HTTP_OK, await queryAgentUsage(deps.pool, userId, agentId, range));
}

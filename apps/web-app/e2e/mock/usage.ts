import { STATUS_BAD_REQUEST, STATUS_NO_CONTENT, readBody, sendJson, type Handler } from './http.js';
import { effectiveModelOf, getAgents } from './model.js';

const AGENT_PATH = /^\/v1\/agents\/([^/:]+)(\/usage)?$/;
const OVERVIEW_CONTROL = '/__mock/overview';
const STATUSES = ['ok', 'provider_not_connected', 'provider_needs_reauth', 'model_not_allowed'];

const ROW_FIELDS = { cache_read_tokens: 0, cache_write_tokens: 0, cost_complete: true };

/** Rows as the server returns them: ordered by provider then model, so not by cost. */
const BY_MODEL = [
  {
    provider: 'anthropic',
    model: 'claude-haiku-4',
    calls: 1,
    input_tokens: 200,
    output_tokens: 40,
    cost_usd_micros: 20000,
    ...ROW_FIELDS,
  },
  {
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    calls: 2,
    input_tokens: 1000,
    output_tokens: 300,
    cost_usd_micros: 130000,
    ...ROW_FIELDS,
  },
];

const TOTALS = {
  calls: 3,
  input_tokens: 1200,
  output_tokens: 340,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  cost_usd_micros: 150000,
  cost_complete: true,
};

/** Spend the budget mock reports: this month matches the usage totals, today is the cheaper call. */
export const SPENT_MONTH_USD_MICROS = TOTALS.cost_usd_micros;
export const SPENT_TODAY_USD_MICROS = 20000;

/** Status the effective model reports; switched by POST /__mock/overview. */
let status = 'ok';

/** True once a spec asked for an agent's pinned model to be its effective one. */
let followPin = false;

/** Restores the effective model status to ok and the default effective model. */
export function resetOverview(): void {
  status = 'ok';
  followPin = false;
}

type Pinned = Parameters<typeof effectiveModelOf>[0];

function effectiveModel(agent: Pinned): unknown {
  const shown = followPin ? agent : { model_provider: null, model_id: null };
  return { ...effectiveModelOf(shown), status };
}

/**
 * Serves GET /v1/agents/:id (with the model the agent would run on now) and
 * GET /v1/agents/:id/usage (fixed 30-day totals) for the agents the mock lists.
 * @param pathname - request path.
 * @returns the body, or undefined when the path is not one of these routes or the agent is unknown.
 */
export function agentOverview(pathname: string): unknown {
  const match = AGENT_PATH.exec(pathname);
  if (!match) return undefined;
  const [, rawId, usage] = match;
  const id = decodeURIComponent(rawId as string);
  const agent = (getAgents() as (Pinned & { id: string })[]).find((a) => a.id === id);
  if (!agent) return undefined;
  if (usage) {
    return {
      agent_id: id,
      from: '2025-01-01T00:00:00.000Z',
      to: '2025-01-31T00:00:00.000Z',
      totals: TOTALS,
      by_model: BY_MODEL,
    };
  }
  return { modelClass: 'general', ...agent, effective_model: effectiveModel(agent) };
}

async function configure(req: Parameters<Handler>[0], res: Parameters<Handler>[1]): Promise<void> {
  const body = JSON.parse((await readBody(req)) || '{}') as {
    status?: string;
    followPin?: boolean;
  };
  if (body.status !== undefined && STATUSES.includes(body.status)) {
    status = body.status;
    followPin = body.followPin === true;
    res.writeHead(STATUS_NO_CONTENT).end();
  } else {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
  }
}

/**
 * Test-only route: POST /__mock/overview with { status } sets the status the agents' effective
 * model reports ('ok', 'provider_not_connected', 'provider_needs_reauth' or 'model_not_allowed');
 * with followPin an agent's pinned model is its effective one, as on the Platform (off by default:
 * the overview specs expect the default model). POST /__mock/reset restores 'ok' and off.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the control.
 */
export const handleOverviewControl: Handler = (req, res, url) => {
  if (req.method !== 'POST' || url.pathname !== OVERVIEW_CONTROL) return false;
  void configure(req, res);
  return true;
};

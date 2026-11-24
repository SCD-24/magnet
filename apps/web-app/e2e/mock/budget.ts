import {
  PutAgentBudget,
  PutAgentBudgetDefault,
  type AgentBudget,
  type AgentBudgetDefault,
} from '@magnet/api-contract';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';
import { getAgents } from './model.js';
import { SPENT_MONTH_USD_MICROS, SPENT_TODAY_USD_MICROS } from './usage.js';

const AGENT_BUDGET = /^\/v1\/agents\/([^/]+)\/budget$/;
const DEFAULT_PATH = '/v1/me/agent-budget-default';

type Limits = Pick<AgentBudget, 'daily_usd_micros' | 'monthly_usd_micros'>;

/** The operator's default: $5 a day and $50 a month, so an agent never saved reads "Server default". */
const DEPLOYMENT: Limits = { daily_usd_micros: 5_000_000, monthly_usd_micros: 50_000_000 };

interface AgentRow extends Limits {
  timezone: string;
  version: number;
}

interface UserDefault extends Limits {
  version: number;
}

/** The agents' own budget rows by agent id, and the caller's saved default (undefined = none). */
const agentRows = new Map<string, AgentRow>();
let userDefault: UserDefault | undefined;

/** Forgets every saved agent budget and the saved default, so the deployment default applies. */
export function resetBudgets(): void {
  agentRows.clear();
  userDefault = undefined;
}

function limitsOf(row: Limits): Limits {
  return { daily_usd_micros: row.daily_usd_micros, monthly_usd_micros: row.monthly_usd_micros };
}

function resolve(row: AgentRow | undefined): Pick<AgentBudget, 'source' | 'effective'> {
  if (row) return { source: 'agent', effective: limitsOf(row) };
  if (userDefault) return { source: 'user_default', effective: limitsOf(userDefault) };
  const off = DEPLOYMENT.daily_usd_micros === null && DEPLOYMENT.monthly_usd_micros === null;
  return { source: off ? 'none' : 'deployment_default', effective: { ...DEPLOYMENT } };
}

function budgetOf(agentId: string): AgentBudget {
  const row = agentRows.get(agentId);
  return {
    daily_usd_micros: row?.daily_usd_micros ?? null,
    monthly_usd_micros: row?.monthly_usd_micros ?? null,
    ...resolve(row),
    timezone: row?.timezone ?? 'UTC',
    version: row?.version ?? 0,
    spent_today_usd_micros: SPENT_TODAY_USD_MICROS,
    spent_month_usd_micros: SPENT_MONTH_USD_MICROS,
    estimated_today_usd_micros: 0,
    estimated_month_usd_micros: 0,
    cost_complete: true,
  };
}

function defaultOf(): AgentBudgetDefault {
  return {
    daily_usd_micros: userDefault?.daily_usd_micros ?? null,
    monthly_usd_micros: userDefault?.monthly_usd_micros ?? null,
    version: userDefault?.version ?? 0,
    saved: userDefault !== undefined,
    deployment: { ...DEPLOYMENT },
  };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

type Res = Parameters<Handler>[1];

function badRequest(res: Res): void {
  sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_argument', message: 'invalid' });
}

function conflict(res: Res, budget: AgentBudget | AgentBudgetDefault): void {
  sendJson(res, STATUS_CONFLICT, { code: 'version_conflict', message: 'changed; reload', budget });
}

async function putAgent(res: Res, raw: Promise<string>, agentId: string): Promise<void> {
  const parsed = PutAgentBudget.safeParse(parseJson(await raw));
  if (!parsed.success) return badRequest(res);
  const { expected_version: expected, ...fields } = parsed.data;
  const version = agentRows.get(agentId)?.version ?? 0;
  if (expected !== version) return conflict(res, budgetOf(agentId));
  agentRows.set(agentId, { ...fields, version: version + 1 });
  sendJson(res, STATUS_OK, budgetOf(agentId));
}

async function putDefault(res: Res, raw: Promise<string>): Promise<void> {
  const parsed = PutAgentBudgetDefault.safeParse(parseJson(await raw));
  if (!parsed.success) return badRequest(res);
  const { expected_version: expected, ...fields } = parsed.data;
  const version = userDefault?.version ?? 0;
  if (expected !== version) return conflict(res, defaultOf());
  userDefault = { ...fields, version: version + 1 };
  sendJson(res, STATUS_OK, defaultOf());
}

function agentRoute(req: Parameters<Handler>[0], res: Res, agentId: string): boolean {
  if (!(getAgents() as { id: string }[]).some((a) => a.id === agentId)) {
    sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
    return true;
  }
  if (req.method === 'GET') sendJson(res, STATUS_OK, budgetOf(agentId));
  else if (req.method === 'PUT') void putAgent(res, readBody(req), agentId);
  else if (req.method === 'DELETE') {
    agentRows.delete(agentId);
    res.writeHead(STATUS_NO_CONTENT).end();
  } else return false;
  return true;
}

function defaultRoute(req: Parameters<Handler>[0], res: Res): boolean {
  if (req.method === 'GET') sendJson(res, STATUS_OK, defaultOf());
  else if (req.method === 'PUT') void putDefault(res, readBody(req));
  else if (req.method === 'DELETE') {
    userDefault = undefined;
    res.writeHead(STATUS_NO_CONTENT).end();
  } else return false;
  return true;
}

/**
 * Serves GET, PUT and DELETE /v1/agents/:id/budget and /v1/me/agent-budget-default from memory,
 * with the platform API's shapes: the limits in force resolve agent row, then the caller's
 * default, then the deployment default; a stale `expected_version` answers 409 `version_conflict`
 * with the current value under `budget`. POST /__mock/reset forgets both.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the budgets.
 */
export const handleBudgets: Handler = (req, res, url) => {
  if (url.pathname === DEFAULT_PATH) return defaultRoute(req, res);
  const match = AGENT_BUDGET.exec(url.pathname);
  if (!match) return false;
  return agentRoute(req, res, decodeURIComponent(match[1] as string));
};

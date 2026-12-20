import type { IncomingMessage, ServerResponse } from 'node:http';
import { PutAgentBudgetDefault } from '@magnet/api-contract';
import type { AgentBudget, AgentBudgetDefault } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import {
  DEFAULT_AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS,
  DEFAULT_AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS,
} from './config.js';
import type { Config } from './config.js';
import { parseBody } from './validation.js';

export const AGENT_BUDGET_DEFAULT_PATH = '/v1/me/agent-budget-default';

export type BudgetLimits = AgentBudget['effective'];

export interface AgentBudgetDefaultDeps {
  pool: pg.Pool;
  deploymentBudget?: BudgetLimits | undefined;
}

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_CONFLICT = 409;
const MAX_BODY_BYTES = 1024;

export function deploymentLimits(daily: number, monthly: number): BudgetLimits {
  return {
    daily_usd_micros: daily > 0 ? daily : null,
    monthly_usd_micros: monthly > 0 ? monthly : null,
  };
}

const BUILT_IN = deploymentLimits(
  DEFAULT_AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS,
  DEFAULT_AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS,
);

export function deploymentBudgetOf(
  config: Pick<
    Config,
    'AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS' | 'AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS'
  >,
): BudgetLimits {
  return deploymentLimits(
    config.AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS ?? DEFAULT_AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS,
    config.AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS ??
      DEFAULT_AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS,
  );
}

export function deploymentOf(deps: Pick<AgentBudgetDefaultDeps, 'deploymentBudget'>): BudgetLimits {
  return deps.deploymentBudget ?? BUILT_IN;
}

interface DefaultRow {
  daily_usd_micros: string | null;
  monthly_usd_micros: string | null;
  version: number;
}

const SELECT_SQL = `SELECT daily_usd_micros::text, monthly_usd_micros::text, version
  FROM runtime.agent_budget_default WHERE user_id = $1`;
const INSERT_SQL = `INSERT INTO runtime.agent_budget_default (user_id, daily_usd_micros, monthly_usd_micros)
  VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING RETURNING version`;
const UPDATE_SQL = `UPDATE runtime.agent_budget_default
  SET daily_usd_micros = $2, monthly_usd_micros = $3, version = version + 1, updated_at = now()
  WHERE user_id = $1 AND version = $4 RETURNING version`;
const DELETE_SQL = 'DELETE FROM runtime.agent_budget_default WHERE user_id = $1';

const toNumber = (v: string | null): number | null => (v === null ? null : Number(v));

const limitsOf = (row: DefaultRow): BudgetLimits => ({
  daily_usd_micros: toNumber(row.daily_usd_micros),
  monthly_usd_micros: toNumber(row.monthly_usd_micros),
});

async function readRow(c: pg.PoolClient, userId: string): Promise<DefaultRow | undefined> {
  return (await c.query<DefaultRow>(SELECT_SQL, [userId])).rows[0];
}

export interface DefaultResolution {
  source: Exclude<AgentBudget['source'], 'agent'>;
  effective: BudgetLimits;
}

export async function resolveDefaultLimits(
  c: pg.PoolClient,
  userId: string,
  deployment: BudgetLimits,
): Promise<DefaultResolution> {
  const row = await readRow(c, userId);
  if (row !== undefined) return { source: 'user_default', effective: limitsOf(row) };
  const off = deployment.daily_usd_micros === null && deployment.monthly_usd_micros === null;
  return { source: off ? 'none' : 'deployment_default', effective: deployment };
}

async function readDefault(
  c: pg.PoolClient,
  userId: string,
  deployment: BudgetLimits,
): Promise<AgentBudgetDefault> {
  const row = await readRow(c, userId);
  const limits = row === undefined ? deploymentLimits(0, 0) : limitsOf(row);
  return { ...limits, version: row?.version ?? 0, saved: row !== undefined, deployment };
}

async function save(c: pg.PoolClient, userId: string, input: PutAgentBudgetDefault) {
  const values = [userId, input.daily_usd_micros, input.monthly_usd_micros];
  const res =
    input.expected_version === 0
      ? await c.query(INSERT_SQL, values)
      : await c.query(UPDATE_SQL, [...values, input.expected_version]);
  return (res.rowCount ?? 0) > 0;
}

async function put(
  deps: AgentBudgetDefaultDeps,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const input = parseBody(PutAgentBudgetDefault, raw, res);
  if (input === undefined) return;
  const out = await withUserContext(deps.pool, userId, async (c) => {
    const saved = await save(c, userId, input);
    return { saved, current: await readDefault(c, userId, deploymentOf(deps)) };
  });
  if (out.saved) return sendJson(res, HTTP_OK, out.current);
  const message = 'the default budget changed; reload it';
  sendError(res, HTTP_CONFLICT, 'version_conflict', message, { budget: out.current });
}

export function isAgentBudgetDefaultRoute(method: string | undefined, path: string): boolean {
  return (
    path === AGENT_BUDGET_DEFAULT_PATH &&
    (method === 'GET' || method === 'PUT' || method === 'DELETE')
  );
}

export function dispatchAgentBudgetDefault(
  deps: AgentBudgetDefaultDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isAgentBudgetDefaultRoute(req.method, path)) return null;
  if (req.method === 'PUT') return put(deps, userId, req, res);
  return withUserContext(deps.pool, userId, async (c) => {
    if (req.method !== 'DELETE') return readDefault(c, userId, deploymentOf(deps));
    await c.query(DELETE_SQL, [userId]);
    return null;
  }).then((current) => {
    if (current === null) res.writeHead(HTTP_NO_CONTENT).end();
    else sendJson(res, HTTP_OK, current);
  });
}

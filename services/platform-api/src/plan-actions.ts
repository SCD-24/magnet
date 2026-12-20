import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ApprovePlanBody,
  ClearPlanRiskBody,
  PLAN_USER_ERROR_CODES,
} from '@magnet/api-contract/plan-view';
import type { PlanUserErrorCode } from '@magnet/api-contract/plan-view';
import { withUserContext } from '@magnet/db';
import { readJsonOr413, sendError } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import { ULID } from './paging.js';

export const PLAN_APPROVE_PATH = /^\/v1\/plans\/([^/]+)\/approve$/;
export const PLAN_RISK_CLEAR_PATH = /^\/v1\/plans\/([^/]+)\/risk\/clear$/;
export const PLAN_FINDING_ACK_PATH = /^\/v1\/plans\/([^/]+)\/findings\/([^/]+)\/acknowledge$/;

export interface PlanActionsDeps {
  pool: pg.Pool;
}

export type SendPlanDetail = (planId: string) => Promise<void>;

const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const MAX_BODY_BYTES = 1024;
const REFUSAL_STATE = 'P0001';

const AckFindingBody = z.object({}).strict();

const REFUSALS: Record<PlanUserErrorCode, readonly [number, string]> = {
  plan_not_found: [HTTP_NOT_FOUND, 'plan not found'],
  plan_finding_unknown: [HTTP_NOT_FOUND, 'finding not found'],
  plan_not_open: [HTTP_CONFLICT, 'plan is not open'],
  plan_not_waiting: [HTTP_CONFLICT, 'plan does not wait for this action'],
  plan_changed: [HTTP_CONFLICT, 'plan changed since it was shown'],
  plan_invalid: [HTTP_UNPROCESSABLE, 'invalid plan action'],
};

type Args = { ok: true; params: unknown[] } | { ok: false; error: z.ZodError };

interface PlanAction {
  path: RegExp;
  sql: string;
  args: (ids: string[], raw: unknown) => Args;
}

function action<T>(
  path: RegExp,
  sql: string,
  schema: z.ZodType<T>,
  params: (ids: string[], body: T) => unknown[],
): PlanAction {
  const args = (ids: string[], raw: unknown): Args => {
    const parsed = schema.safeParse(raw);
    return parsed.success
      ? { ok: true, params: params(ids, parsed.data) }
      : { ok: false, error: parsed.error };
  };
  return { path, sql, args };
}

const ACTIONS: readonly PlanAction[] = [
  action(PLAN_APPROVE_PATH, 'SELECT runtime.plan_approve($1, $2)', ApprovePlanBody, (ids, b) => [
    ids[0],
    b.version,
  ]),
  action(
    PLAN_RISK_CLEAR_PATH,
    'SELECT runtime.plan_clear_risk($1, $2::text[], $3)',
    ClearPlanRiskBody,
    (ids, b) => [ids[0], b.flags, b.version],
  ),
  action(
    PLAN_FINDING_ACK_PATH,
    'SELECT runtime.plan_ack_finding($1, $2)',
    AckFindingBody,
    (ids) => [ids[0], ids[1]],
  ),
];

interface Ctx {
  deps: PlanActionsDeps;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
  sendDetail: SendPlanDetail;
}

function issueFields(issue: z.core.$ZodIssue): string[] {
  if (issue.code === 'unrecognized_keys') return issue.keys;
  return [issue.path.length > 0 ? issue.path.map(String).join('.') : 'body'];
}

function invalidBody(res: ServerResponse, error: z.ZodError): void {
  const fields = [...new Set(error.issues.flatMap(issueFields))];
  sendError(res, HTTP_UNPROCESSABLE, 'invalid_body', `invalid fields: ${fields.join(', ')}`, {
    fields,
  });
}

function refusalOf(err: unknown): PlanUserErrorCode | undefined {
  if (!(err instanceof Error) || (err as { code?: unknown }).code !== REFUSAL_STATE)
    return undefined;
  const codes: readonly string[] = PLAN_USER_ERROR_CODES;
  return codes.includes(err.message) ? (err.message as PlanUserErrorCode) : undefined;
}

async function runAction(c: Ctx, a: PlanAction, ids: string[]): Promise<void> {
  if (!ids.every((id) => ULID.test(id))) {
    return sendError(c.res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid id');
  }
  const raw = await readJsonOr413(c.req, c.res, MAX_BODY_BYTES);
  if (raw === null) return;
  const args = a.args(ids, raw);
  if (!args.ok) return invalidBody(c.res, args.error);
  try {
    await withUserContext(c.deps.pool, c.userId, (client) => client.query(a.sql, args.params));
  } catch (err) {
    const code = refusalOf(err);
    if (code === undefined) throw err;
    const [status, message] = REFUSALS[code];
    return sendError(c.res, status, code, message);
  }
  return c.sendDetail(ids[0] ?? '');
}

export function isPlanActionRoute(method: string | undefined, path: string): boolean {
  return method === 'POST' && ACTIONS.some((a) => a.path.test(path));
}

export function dispatchPlanActions(
  deps: PlanActionsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
  sendDetail: SendPlanDetail,
): Promise<void> | null {
  if (req.method !== 'POST') return null;
  for (const a of ACTIONS) {
    const m = a.path.exec(path);
    if (m !== null) return runAction({ deps, userId, req, res, sendDetail }, a, m.slice(1));
  }
  return null;
}

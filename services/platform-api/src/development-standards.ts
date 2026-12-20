import type { IncomingMessage, ServerResponse } from 'node:http';
import { DecideRepoStandardsBody, DevStandardsDoc } from '@magnet/api-contract/dev-standards';
import { withUserContext } from '@magnet/db';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { z } from 'zod';
import { ownedAgent } from './agent-setup.js';
import { putStandards, readStandards } from './development-store.js';
import { ULID } from './paging.js';
import type { SendPlanDetail } from './plan-actions.js';
import type { SetupDeps } from './setup-skill-rows.js';

export const ME_STANDARDS_PATH = '/v1/me/development/standards';
export const AGENT_STANDARDS_PATH = /^\/v1\/agents\/([^/]+)\/development\/standards$/;
export const PLAN_STANDARDS_DECIDE_PATH = /^\/v1\/plans\/([^/]+)\/standards\/decide$/;

export type StandardsDeps = Pick<SetupDeps, 'pool' | 'agents' | 'nativeDevelopment'>;
export type DecideDeps = Pick<StandardsDeps, 'pool' | 'nativeDevelopment'>;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const MAX_BODY_BYTES = 20_000;
const MAX_DECIDE_BYTES = 1024;
const REFUSAL_STATE = 'P0001';
const DECIDE_REFUSALS: Readonly<Record<string, number>> = {
  plan_not_found: HTTP_NOT_FOUND,
  standards_none: HTTP_NOT_FOUND,
  standards_changed: HTTP_CONFLICT,
};
const DECIDE_SQL = 'SELECT runtime.repo_standard_decide($1, $2, $3)';
const PutStandardsBody = z.object({ doc: DevStandardsDoc }).strict();

export function isStandardsRoute(method: string | undefined, path: string): boolean {
  const known = path === ME_STANDARDS_PATH || AGENT_STANDARDS_PATH.test(path);
  return known && (method === 'GET' || method === 'PUT');
}

export function isStandardsDecideRoute(method: string | undefined, path: string): boolean {
  return method === 'POST' && PLAN_STANDARDS_DECIDE_PATH.test(path);
}

function say(res: ServerResponse, status: number, code: string): undefined {
  sendError(res, status, code, code.replace(/_/g, ' '));
  return undefined;
}

function firstPath(error: z.ZodError): string {
  const issue = error.issues[0];
  const path = (issue?.path ?? []).map(String);
  if (issue?.code === 'unrecognized_keys') path.push(...issue.keys.slice(0, 1));
  return path.length > 0 ? path.join('.') : 'body';
}

async function currentDoc(
  deps: StandardsDeps,
  userId: string,
  scope: 'user' | 'agent',
  scopeId: string,
): Promise<DevStandardsDoc> {
  const stored = await withUserContext(deps.pool, userId, (c) => readStandards(c, scope, scopeId));
  const parsed = DevStandardsDoc.safeParse(stored);
  return parsed.success ? parsed.data : {};
}

async function store(
  deps: StandardsDeps,
  userId: string,
  scope: 'user' | 'agent',
  scopeId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const parsed = PutStandardsBody.safeParse(raw);
  if (!parsed.success) {
    const path = firstPath(parsed.error);
    return sendError(res, HTTP_UNPROCESSABLE, 'standards_invalid', `invalid at ${path}`, { path });
  }
  const { doc } = parsed.data;
  await withUserContext(deps.pool, userId, (c) => putStandards(c, scope, scopeId, doc));
  sendJson(res, HTTP_OK, { doc });
}

export function dispatchStandards(
  deps: StandardsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isStandardsRoute(req.method, path)) return null;
  if (deps.nativeDevelopment !== true) {
    say(res, HTTP_NOT_FOUND, 'not_found');
    return Promise.resolve();
  }
  const agentId = AGENT_STANDARDS_PATH.exec(path)?.[1] ?? null;
  return handle(deps, userId, agentId, req, res);
}

async function handle(
  deps: StandardsDeps,
  userId: string,
  agentId: string | null,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (agentId !== null && !ULID.test(agentId)) return say(res, HTTP_BAD_REQUEST, 'invalid_id');
  if (agentId !== null && (await ownedAgent(deps, userId, agentId, res)) === undefined) return;
  const [scope, scopeId] =
    agentId === null ? (['user', ''] as const) : (['agent', agentId] as const);
  if (req.method === 'PUT') return store(deps, userId, scope, scopeId, req, res);
  sendJson(res, HTTP_OK, { doc: await currentDoc(deps, userId, scope, scopeId) });
}

function invalidBody(res: ServerResponse, error: z.ZodError): void {
  const fields = [
    ...new Set(
      error.issues.flatMap((i) =>
        i.code === 'unrecognized_keys' ? i.keys : [i.path.join('.') || 'body'],
      ),
    ),
  ];
  sendError(res, HTTP_UNPROCESSABLE, 'invalid_body', `invalid fields: ${fields.join(', ')}`, {
    fields,
  });
}

function refusalOf(err: unknown): number | undefined {
  if (!(err instanceof Error) || (err as { code?: unknown }).code !== REFUSAL_STATE) {
    return undefined;
  }
  return Object.hasOwn(DECIDE_REFUSALS, err.message) ? DECIDE_REFUSALS[err.message] : undefined;
}

async function decide(
  deps: DecideDeps,
  userId: string,
  planId: string,
  req: IncomingMessage,
  res: ServerResponse,
  sendDetail: SendPlanDetail,
): Promise<void> {
  if (!ULID.test(planId)) return say(res, HTTP_BAD_REQUEST, 'invalid_id');
  const raw = await readJsonOr413(req, res, MAX_DECIDE_BYTES);
  if (raw === null) return;
  const body = DecideRepoStandardsBody.safeParse(raw);
  if (!body.success) return invalidBody(res, body.error);
  const params = [planId, body.data.sha256, body.data.approve];
  try {
    await withUserContext(deps.pool, userId, (c) => c.query(DECIDE_SQL, params));
  } catch (err) {
    const status = refusalOf(err);
    if (status === undefined) throw err;
    return say(res, status, (err as Error).message);
  }
  return sendDetail(planId);
}

export function dispatchStandardsDecide(
  deps: DecideDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
  sendDetail: SendPlanDetail,
): Promise<void> | null {
  if (!isStandardsDecideRoute(req.method, path)) return null;
  if (deps.nativeDevelopment !== true) {
    say(res, HTTP_NOT_FOUND, 'not_found');
    return Promise.resolve();
  }
  const planId = PLAN_STANDARDS_DECIDE_PATH.exec(path)?.[1] ?? '';
  return decide(deps, userId, planId, req, res, sendDetail);
}

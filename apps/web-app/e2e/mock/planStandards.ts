import { DecideRepoStandardsBody } from '@magnet/api-contract/dev-standards';
import type { PlanDetail } from '@magnet/api-contract/plan-view';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  STATUS_CONFLICT,
  STATUS_NOT_FOUND,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';

const DECIDE_PATH = /^\/v1\/plans\/([^/]+)\/standards\/decide$/;
const STATUS_UNPROCESSABLE = 422;

export interface StandardsPlan {
  standards?: PlanDetail['standards'];
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  try {
    return JSON.parse(await readBody(req)) as unknown;
  } catch {
    return undefined;
  }
}

async function decide<T extends StandardsPlan>(
  ctx: { req: IncomingMessage; res: ServerResponse; answer: (plan: T) => unknown },
  plan: T | undefined,
) {
  const { req, res, answer } = ctx;
  const body = DecideRepoStandardsBody.safeParse(await readJson(req));
  if (!plan) return sendJson(res, STATUS_NOT_FOUND, { code: 'plan_not_found' });
  if (!body.success) return sendJson(res, STATUS_UNPROCESSABLE, { code: 'invalid_body' });
  const repo = plan.standards?.repo;
  if (!plan.standards || !repo) return sendJson(res, STATUS_NOT_FOUND, { code: 'standards_none' });
  if (repo.sha256 !== body.data.sha256) {
    return sendJson(res, STATUS_CONFLICT, { code: 'standards_changed' });
  }
  const state = body.data.approve ? 'applied' : 'rejected';
  plan.standards = { ...plan.standards, repo: { ...repo, state } };
  sendJson(res, STATUS_OK, answer(plan));
}

export function handlePlanStandards<T extends StandardsPlan>(
  find: (planId: string) => T | undefined,
  answer: (plan: T) => unknown,
): Handler {
  return (req, res, url) => {
    const hit = req.method === 'POST' ? DECIDE_PATH.exec(url.pathname) : null;
    if (!hit) return false;
    void decide({ req, res, answer }, find(decodeURIComponent(hit[1] as string)));
    return true;
  };
}

import { CreateFeedback, SetAgentEffort } from '@magnet/api-contract';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_CREATED,
  STATUS_NOT_FOUND,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';
import { fixtureId } from './ids.js';
import { effectiveModelOf, getAgents, getCatalog, saveAgent } from './model.js';

const EFFORT_PATH = /^\/v1\/agents\/([^/]+)\/effort$/;
const STATUS_UNPROCESSABLE = 422;

type Listed = Parameters<typeof saveAgent>[0];

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function supportsEffort(agent: Listed): boolean {
  const { provider, model } = effectiveModelOf(agent);
  const found = getCatalog().models.find((m) => m.provider === provider && m.model === model);
  return found?.supports_effort !== false;
}

/** The saved agent; like the Platform it carries no `effort` key once the effort is cleared. */
function withEffort(agent: Listed, effort: Listed['effort']): Listed {
  const next = { ...agent, version: (agent.version ?? 0) + 1, effort };
  if (!effort) delete next.effort;
  return next;
}

function resolve(agent: Listed, body: SetAgentEffort): [number, unknown] {
  if (body.effort !== null && !supportsEffort(agent)) {
    const message = 'the agent’s current model does not support reasoning effort';
    return [STATUS_UNPROCESSABLE, { code: 'effort_unsupported', message }];
  }
  if (body.expected_version !== agent.version) {
    return [STATUS_CONFLICT, { code: 'version_conflict', message: 'version_conflict', agent }];
  }
  const next = withEffort(agent, body.effort ?? undefined);
  saveAgent(next);
  return [STATUS_OK, next];
}

async function putEffort(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const body = SetAgentEffort.safeParse(parse(await readBody(req)));
  const agent = (getAgents() as Listed[]).find((a) => a.id === id);
  if (!agent) sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  else if (!body.success) sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_request' });
  else sendJson(res, ...resolve(agent, body.data));
}

async function fileFeedback(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = CreateFeedback.safeParse(parse(await readBody(req)));
  if (!body.success) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_request' });
  sendJson(res, STATUS_CREATED, { id: fixtureId('feedback', 1) });
}

/**
 * PUT /v1/agents/:id/effort (422 effort_unsupported, 409 version_conflict) and POST /v1/feedback.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when answered.
 */
export const handleEffortAndFeedback: Handler = (req, res, url) => {
  const effort = req.method === 'PUT' ? EFFORT_PATH.exec(url.pathname) : null;
  const feedback = req.method === 'POST' && url.pathname === '/v1/feedback';
  if (effort) void putEffort(req, res, decodeURIComponent(effort[1] ?? ''));
  if (feedback) void fileFeedback(req, res);
  return Boolean(effort) || feedback;
};

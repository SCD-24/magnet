import type { ServerResponse } from 'node:http';
import { getCreateBodies } from './created.js';
import { getMessages } from './thread.js';
import {
  STATUS_BAD_REQUEST,
  STATUS_NO_CONTENT,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';

/** One write the API received; `agentId` is null when the path names no agent. */
export interface LoggedRequest {
  method: string;
  path: string;
  agentId: string | null;
}

const AGENT_PATH = /^\/v1\/agents\/([^/]+)(?:\/|$)/;

let log: LoggedRequest[] = [];
let delays = new Map<string, number>();

/** Forgets the request log and every put delay. */
export function resetAudit(): void {
  log = [];
  delays = new Map();
}

/**
 * Logs a PUT so a test can assert which agents were written.
 * @param method - HTTP method.
 * @param pathname - request path.
 */
export function recordWrite(method: string | undefined, pathname: string): void {
  if (method !== 'PUT') return;
  const hit = AGENT_PATH.exec(pathname);
  const agentId = hit ? decodeURIComponent(hit[1] as string) : null;
  log.push({ method, path: pathname, agentId });
}

/**
 * Sends a JSON response, after this agent's configured put delay (state is already committed).
 * @param res - the response.
 * @param agentId - agent whose PUT this answers.
 * @param status - HTTP status.
 * @param body - value to serialise.
 */
export function sendAfterDelay(
  res: ServerResponse,
  agentId: string,
  status: number,
  body: unknown,
): void {
  const ms = delays.get(agentId) ?? 0;
  if (ms > 0) setTimeout(() => sendJson(res, status, body), ms);
  else sendJson(res, status, body);
}

function parseDelay(raw: string): { agentId?: unknown; ms?: unknown } {
  try {
    return JSON.parse(raw || '{}') as { agentId?: unknown; ms?: unknown };
  } catch {
    return {};
  }
}

async function setDelay(res: ServerResponse, raw: string): Promise<void> {
  const data = parseDelay(raw);
  if (typeof data.agentId !== 'string' || typeof data.ms !== 'number') {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
    return;
  }
  delays.set(data.agentId, data.ms);
  res.writeHead(STATUS_NO_CONTENT).end();
}

/**
 * Test-only routes: GET /__mock/requests lists the PUTs received ({ requests }), GET
 * /__mock/messages lists the POST /v1/messages bodies ({ messages }), and
 * POST /__mock/put-delay with { agentId, ms } delays only that agent's PUT responses.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the audit controls.
 */
export const handleAudit: Handler = (req, res, url) => {
  if (req.method === 'GET' && url.pathname === '/__mock/requests') {
    sendJson(res, STATUS_OK, { requests: log });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/__mock/messages') {
    sendJson(res, STATUS_OK, { messages: getMessages() });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/__mock/created') {
    sendJson(res, STATUS_OK, { bodies: getCreateBodies() });
    return true;
  }
  if (req.method !== 'POST' || url.pathname !== '/__mock/put-delay') return false;
  void readBody(req).then((raw) => setDelay(res, raw));
  return true;
};

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { CancelTasksRequest } from '@magnet/api-contract';
import { handleApi } from './api.js';
import { handleAudit } from './audit.js';
import {
  ORIGIN,
  PORT,
  STATUS_ACCEPTED,
  STATUS_BAD_REQUEST,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  readBody,
  sendJson,
  type Handler,
} from './http.js';
import { handleComputerControl } from './computer.js';
import { handleDevelopmentControl } from './development.js';
import { handleFaultControl } from './faults.js';
import { handleControl } from './model.js';
import { handleOidc } from './oidc.js';
import { handleRoutinesControl } from './routines.js';
import { handleSettingsPages } from './settingsPages.js';
import { handleSharedFilesControl } from './sharedFiles.js';
import { handleThreadControl } from './threadRoutes.js';
import { handleOverviewControl } from './usage.js';
import { handleWebSearchControl } from './webSearch.js';

const health: Handler = (req, res, url) => {
  if (req.method !== 'GET' || url.pathname !== '/healthz') return false;
  sendJson(res, STATUS_OK, { ok: true });
  return true;
};

function answerCancel(res: ServerResponse, raw: string): void {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    body = undefined;
  }
  const parsed = CancelTasksRequest.safeParse(body);
  if (!parsed.success) return sendJson(res, STATUS_BAD_REQUEST, { code: 'validation' });
  sendJson(res, STATUS_ACCEPTED, { task_ids: parsed.data.task_ids });
}

/**
 * POST /v1/tasks:cancel: validates the body like platform-api and answers 202 with the ids. The
 * mock has no stream, so a spec pushes each task's task.cancelled (taskCancelledEvent in
 * thread.ts) on the page's stubbed stream once it has seen the request.
 */
const handleTaskCancel: Handler = (req: IncomingMessage, res, url) => {
  if (req.method !== 'POST' || url.pathname !== '/v1/tasks:cancel') return false;
  void readBody(req).then((raw) => answerCancel(res, raw));
  return true;
};

const handlers: Handler[] = [
  health,
  handleOidc,
  handleFaultControl,
  handleAudit,
  handleControl,
  handleSharedFilesControl,
  handleRoutinesControl,
  handleComputerControl,
  handleOverviewControl,
  handleWebSearchControl,
  handleDevelopmentControl,
  handleTaskCancel,
  handleThreadControl,
  handleSettingsPages,
  handleApi,
];

function cors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Expose-Headers', 'ETag, Content-Disposition');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, If-Match, If-None-Match',
  );
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
}

function dispatch(req: IncomingMessage, res: ServerResponse): void {
  cors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(STATUS_NO_CONTENT);
    res.end();
    return;
  }
  const url = new URL(req.url ?? '/', ORIGIN);
  if (!handlers.some((handler) => handler(req, res, url))) {
    sendJson(res, STATUS_NOT_FOUND, { code: 'not_found' });
  }
}

createServer(dispatch).listen(PORT);

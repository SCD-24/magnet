import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { handleApi } from './api.js';
import { handleAudit } from './audit.js';
import {
  ORIGIN,
  PORT,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  sendJson,
  type Handler,
} from './http.js';
import { handleComputerControl } from './computer.js';
import { handleFaultControl } from './faults.js';
import { handleControl } from './model.js';
import { handleOidc } from './oidc.js';
import { handleRoutinesControl } from './routines.js';
import { handleSharedFilesControl } from './sharedFiles.js';
import { handleOverviewControl } from './usage.js';
import { handleWebSearchControl } from './webSearch.js';

const health: Handler = (req, res, url) => {
  if (req.method !== 'GET' || url.pathname !== '/healthz') return false;
  sendJson(res, STATUS_OK, { ok: true });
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

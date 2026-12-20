import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { Computer } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';
import type { ComputerDeps } from './computer.js';
import { COMPUTER_RPC_TIMEOUT_MS } from './computer-wake.js';
import { ULID } from './paging.js';
import { sendUpstreamError } from './upstream-errors.js';

export const WAKES_PATH = '/v1/computer/wakes';
export const WAKE_CANCEL_PATH = /^\/v1\/computer\/wakes\/([^/]+)\/cancel$/;

export const MAX_LISTED_WAKES = 50;

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;
const RPC = { timeoutMs: COMPUTER_RPC_TIMEOUT_MS };

export type ComputerWakesDeps = Pick<ComputerDeps, 'computer' | 'computerVmsAvailable'>;

type RuntimeWake = Awaited<ReturnType<Client<typeof Computer>['listWakes']>>['wakes'][number];

export interface PendingWake {
  id: string;
  agent_id: string;
  kind: string;
  program_name: string;
  note: string;
  deadline_at: number;
  created_at: number;
  hold: WakeHold | null;
}

export interface WakeHold {
  task_id: string;
  task_status: string;
  task_since: number;
  held_secs: number;
  stale: boolean;
}

export function isComputerWakesRoute(method: string | undefined, path: string): boolean {
  if (path === WAKES_PATH) return method === 'GET';
  return WAKE_CANCEL_PATH.test(path) && method === 'POST';
}

function toWake(w: RuntimeWake): PendingWake {
  return {
    id: w.id,
    agent_id: w.agentId,
    kind: w.kind,
    program_name: w.programName,
    note: w.note,
    deadline_at: Number(w.deadlineAt),
    created_at: Number(w.createdAt),
    hold: toHold(w.hold),
  };
}

function toHold(h: RuntimeWake['hold']): WakeHold | null {
  if (h === undefined) return null;
  return {
    task_id: h.taskId,
    task_status: h.taskStatus,
    task_since: Number(h.taskSince),
    held_secs: Number(h.heldSecs),
    stale: h.stale,
  };
}

async function list(
  computer: Client<typeof Computer>,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const agentId = new URL(req.url ?? '/', 'http://x').searchParams.get('agent_id') ?? '';
  if (agentId !== '' && !ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  try {
    const { wakes } = await computer.listWakes({ userId, agentId }, RPC);
    sendJson(res, HTTP_OK, { wakes: wakes.slice(0, MAX_LISTED_WAKES).map(toWake) });
  } catch (err) {
    sendUpstreamError(res, err, 'computer_unavailable');
  }
}

async function cancel(
  computer: Client<typeof Computer>,
  userId: string,
  wakeId: string,
  res: ServerResponse,
): Promise<void> {
  if (!ULID.test(wakeId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid wake id');
  }
  try {
    await computer.cancelWake({ userId, wakeId }, RPC);
    res.writeHead(HTTP_NO_CONTENT).end();
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) {
      return sendError(res, HTTP_NOT_FOUND, 'wake_not_found', 'no such pending wake');
    }
    sendUpstreamError(res, err, 'computer_unavailable');
  }
}

export async function handleComputerWakes(
  deps: ComputerWakesDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const { computer } = deps;
  if (deps.computerVmsAvailable === false || computer === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'computer_unavailable', 'no computer available');
  }
  const cancelled = WAKE_CANCEL_PATH.exec(path);
  if (cancelled === null) return list(computer, userId, req, res);
  return cancel(computer, userId, cancelled[1] ?? '', res);
}

export function dispatchComputerWakes(
  deps: ComputerWakesDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isComputerWakesRoute(req.method, path)) return null;
  return handleComputerWakes(deps, userId, req, path, res);
}

import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { Computer } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';
import type { ComputerDeps } from './computer.js';
import { COMPUTER_RPC_TIMEOUT_MS } from './computer-wake.js';
import { ULID } from './paging.js';
import { sendUpstreamError } from './upstream-errors.js';

/** Path of the caller's pending wakes (GET), optionally `?agent_id=` of one agent. */
export const WAKES_PATH = '/v1/computer/wakes';
/** Path of one wake's cancel (POST); capture 1 is the wake id. */
export const WAKE_CANCEL_PATH = /^\/v1\/computer\/wakes\/([^/]+)\/cancel$/;

/**
 * Most wakes one list answers. ListWakes has no cursor: the runtime caps pending wakes per user
 * (`WAKE_MAX_PENDING_PER_USER`, 30 by default, services/computer-runtime/src/config/wake.rs), so
 * the whole list is one page. This hard cap only bounds the answer should that config be raised.
 */
export const MAX_LISTED_WAKES = 50;

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;
const RPC = { timeoutMs: COMPUTER_RPC_TIMEOUT_MS };

/** Dependencies of the wake routes. */
export type ComputerWakesDeps = Pick<ComputerDeps, 'computer' | 'computerVmsAvailable'>;

type RuntimeWake = Awaited<ReturnType<Client<typeof Computer>['listWakes']>>['wakes'][number];

/** A pending wake as the REST answer has it; `note` is the agent's untrusted plain text. */
export interface PendingWake {
  id: string;
  agent_id: string;
  kind: string;
  program_name: string;
  note: string;
  deadline_at: number;
  created_at: number;
  /**
   * Set only for a due wake that the runtime's sweep is holding back because a task of its agent
   * is queued or running; null when it is not due, nothing holds it or that could not be read.
   */
  hold: WakeHold | null;
}

/** The task holding a due wake back. All times are epoch seconds; 0 means unknown. */
export interface WakeHold {
  task_id: string;
  /** `queued` or `running`. */
  task_status: string;
  /** When that task was created. */
  task_since: number;
  /** Seconds since the wake was due. */
  held_secs: number;
  /** The wake has been held for the runtime's maximum hold age (six hours): flagged only. */
  stale: boolean;
}

/**
 * Whether a request is one of the wake routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isComputerWakesRoute(method: string | undefined, path: string): boolean {
  if (path === WAKES_PATH) return method === 'GET';
  return WAKE_CANCEL_PATH.test(path) && method === 'POST';
}

/** The runtime's wake as the REST answer has it. */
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

/** The runtime's hold on a due wake as the REST answer has it; null when the wake has none. */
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

/** Answer the caller's pending wakes, of `agent_id` only when the query sets it. */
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

/** Cancel the caller's pending wake `wakeId`: 204, or 404 when the caller has no such wake. */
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

/**
 * Handle `GET /v1/computer/wakes` (the caller's pending wakes, soonest deadline first, at most
 * {@link MAX_LISTED_WAKES}; 400 `invalid_id` for an `agent_id` that is not a ULID) and
 * `POST /v1/computer/wakes/:wakeId/cancel` (204; 404 `wake_not_found`; 400 `invalid_id`). Both act
 * for the authenticated caller only; no user id is read from the request. Neither wakes a VM.
 * @param deps - Computer Runtime client.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 */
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

/**
 * The wake handler for a matching request, or null when none matches.
 * @param deps - Computer Runtime client.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 */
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

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { COMPUTER_VIEW_TICKET_TTL_SECONDS } from '@magnet/api-contract';
import type { ComputerStatus, ComputerViewTicket } from '@magnet/api-contract';
import { ControlLock, VmKind, VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';

/** Path of an agent's computer status (GET); capture 1 is the agent id. */
export const AGENT_COMPUTER_PATH = /^\/v1\/agents\/([^/]+)\/computer$/;
/** Path that issues a stream ticket (POST); capture 1 is the agent id. */
export const VIEW_TICKET_PATH = /^\/v1\/agents\/([^/]+)\/computer\/view-ticket$/;

/** Dependencies of the computer routes. */
export interface ComputerDeps {
  agents: Client<typeof Agents>;
  /** Computer Runtime client; absent when COMPUTER_URL is unset (routes answer 503). */
  computer?: Client<typeof Computer> | undefined;
  /** HMAC key of view tickets; absent when COMPUTER_TICKET_SECRET is unset (routes answer 503). */
  computerTicketSecret?: string | undefined;
  /** Clock in epoch milliseconds (tests). */
  now?: (() => number) | undefined;
}

/** What a view ticket binds: the user, the agent and its VM, a nonce and an expiry. */
export interface TicketClaims {
  /** User id. */
  u: string;
  /** Agent id. */
  a: string;
  /** VM id the ticket was issued for. */
  vm: string;
  /** Single-use nonce. */
  n: string;
  /** Expiry, epoch seconds. */
  exp: number;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const NONCE_BYTES = 16;
const MS_PER_SECOND = 1000;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * Whether a request is one of the computer routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isComputerRoute(method: string | undefined, path: string): boolean {
  if (AGENT_COMPUTER_PATH.test(path)) return method === 'GET';
  return VIEW_TICKET_PATH.test(path) && method === 'POST';
}

const sign = (secret: string, body: string): Buffer =>
  createHmac('sha256', secret).update(body).digest();

/**
 * Issue a signed, self-contained view ticket.
 * @param secret - HMAC key.
 * @param claims - what the ticket binds.
 */
export function signTicket(secret: string, claims: TicketClaims): string {
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${body}.${sign(secret, body).toString('base64url')}`;
}

/** Why a ticket was rejected. */
export type TicketFailure = 'invalid' | 'expired';

function isClaims(v: unknown): v is TicketClaims {
  const c = v as Partial<Record<keyof TicketClaims, unknown>> | null;
  return (
    typeof c === 'object' &&
    c !== null &&
    typeof c.u === 'string' &&
    typeof c.a === 'string' &&
    typeof c.vm === 'string' &&
    typeof c.n === 'string' &&
    typeof c.exp === 'number'
  );
}

/**
 * Verify a ticket's signature and expiry. Single use is enforced by the stream gateway.
 * @param secret - HMAC key.
 * @param ticket - the ticket string.
 * @param nowSeconds - current time, epoch seconds.
 * @returns the claims, or why the ticket is rejected.
 */
export function verifyTicket(
  secret: string,
  ticket: string,
  nowSeconds: number,
): TicketClaims | TicketFailure {
  const [body, mac, extra] = ticket.split('.');
  if (!body || !mac || extra !== undefined) return 'invalid';
  const given = Buffer.from(mac, 'base64url');
  const want = sign(secret, body);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return 'invalid';
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return 'invalid';
  }
  if (!isClaims(claims)) return 'invalid';
  return claims.exp <= nowSeconds ? 'expired' : claims;
}

/** The runtime's view of a desktop that the status mapping needs. */
export interface RuntimeStatus {
  state: VmState;
  lock: ControlLock;
  lockVersion: number;
  etaSeconds: number;
}

/**
 * Map the Computer Runtime's VM state and lock to what the viewer sees.
 * @param s - runtime status.
 */
export function toViewStatus(s: RuntimeStatus): ComputerStatus {
  const base = { eta_seconds: Math.max(0, s.etaSeconds), lock_version: Math.max(0, s.lockVersion) };
  switch (s.state) {
    case VmState.STARTING:
      return { ...base, state: 'waking' };
    case VmState.RUNNING: {
      const user = s.lock === ControlLock.USER || s.lock === ControlLock.HANDOFF_PENDING;
      const requested = s.lock === ControlLock.REQUESTED;
      return {
        ...base,
        state: user ? 'user' : 'agent',
        eta_seconds: 0,
        ...(requested ? { control_requested: true } : {}),
      };
    }
    case VmState.PAUSED:
    case VmState.HIBERNATED:
      return { ...base, state: 'asleep' };
    default:
      return { ...base, state: 'offline', eta_seconds: 0 };
  }
}

/** Status of a desktop whose VM was never started: asleep, to be woken by the first view. */
const NEVER_STARTED: ComputerStatus = { state: 'asleep', eta_seconds: 0, lock_version: 0 };
/** Status shown when the Computer Runtime cannot be reached. */
const UNREACHABLE: ComputerStatus = { state: 'offline', eta_seconds: 0, lock_version: 0 };

/**
 * Read an agent's computer status from the runtime; never throws.
 * @param computer - Computer Runtime client.
 * @param userId - owner.
 * @param agentId - agent.
 */
export async function readStatus(
  computer: Client<typeof Computer>,
  userId: string,
  agentId: string,
): Promise<ComputerStatus> {
  try {
    const r = await computer.getStatus({ userId, agentId, kind: VmKind.ISOLATED });
    return toViewStatus(r);
  } catch (err) {
    return err instanceof ConnectError && err.code === Code.NotFound ? NEVER_STARTED : UNREACHABLE;
  }
}

/** Result of an ownership check. */
export type Ownership = 'owned' | 'not_found' | 'unavailable';

/**
 * Whether `userId` owns `agentId`: the registry answers NOT_FOUND for another user's agent.
 * @param agents - registry Agents client.
 * @param userId - caller.
 * @param agentId - agent.
 */
export async function checkOwnership(
  agents: Client<typeof Agents>,
  userId: string,
  agentId: string,
): Promise<Ownership> {
  try {
    await agents.getAgent({ userId, agentId });
    return 'owned';
  } catch (err) {
    return err instanceof ConnectError && err.code === Code.NotFound ? 'not_found' : 'unavailable';
  }
}

function failTicket(err: unknown, res: ServerResponse): void {
  const code = err instanceof ConnectError ? err.code : undefined;
  if (code === Code.NotFound) return sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
  if (code === Code.FailedPrecondition) {
    return sendError(res, HTTP_CONFLICT, 'computer_not_ready', 'computer cannot start now');
  }
  sendError(res, HTTP_BAD_GATEWAY, 'computer_unavailable', 'computer unavailable');
}

async function issueTicket(
  computer: Client<typeof Computer>,
  secret: string,
  now: number,
  ids: { userId: string; agentId: string },
  res: ServerResponse,
): Promise<void> {
  try {
    const vm = await computer.ensureRunning({ ...ids, kind: VmKind.ISOLATED });
    const exp = Math.floor(now / MS_PER_SECOND) + COMPUTER_VIEW_TICKET_TTL_SECONDS;
    const n = randomBytes(NONCE_BYTES).toString('base64url');
    const claims = { u: ids.userId, a: ids.agentId, vm: vm.vmId, n, exp };
    const ticket = signTicket(secret, claims);
    const body: ComputerViewTicket = { ticket, expires_in: COMPUTER_VIEW_TICKET_TTL_SECONDS };
    sendJson(res, HTTP_OK, body);
  } catch (err) {
    failTicket(err, res);
  }
}

/** Send the error for a caller who does not own the agent; true when it did. */
async function refuseNonOwner(
  deps: ComputerDeps,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<boolean> {
  const owned = await checkOwnership(deps.agents, userId, agentId);
  if (owned === 'not_found') sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
  if (owned === 'unavailable') {
    sendError(res, HTTP_BAD_GATEWAY, 'registry_unavailable', 'registry unavailable');
  }
  return owned !== 'owned';
}

/**
 * Handle `GET /v1/agents/:id/computer` (status) and `POST /v1/agents/:id/computer/view-ticket`
 * (wake the computer if needed and issue a 60 s single-use stream ticket). Only the agent's
 * owner is served; anyone else gets the same 404 as for a missing agent.
 * @param deps - registry and Computer Runtime clients and the ticket secret.
 * @param userId - authenticated caller.
 * @param path - request path.
 * @param method - HTTP method.
 * @param res - response.
 */
export async function handleComputer(
  deps: ComputerDeps,
  userId: string,
  path: string,
  method: string | undefined,
  res: ServerResponse,
): Promise<void> {
  const ticketRoute = VIEW_TICKET_PATH.exec(path);
  const agentId = (ticketRoute ?? AGENT_COMPUTER_PATH.exec(path))?.[1] ?? '';
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  const { computer, computerTicketSecret: secret } = deps;
  if (computer === undefined || secret === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'computer_unavailable', 'computer not configured');
  }
  if (await refuseNonOwner(deps, userId, agentId, res)) return;
  if (method === 'POST') {
    return issueTicket(computer, secret, (deps.now ?? Date.now)(), { userId, agentId }, res);
  }
  sendJson(res, HTTP_OK, await readStatus(computer, userId, agentId));
}

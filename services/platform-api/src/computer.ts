import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { COMPUTER_VIEW_TICKET_TTL_SECONDS } from '@magnet/api-contract';
import type {
  ComputerStatus,
  ComputerViewTicket,
  OwnComputer,
  OwnComputerState,
} from '@magnet/api-contract';
import { ControlLock, VmKind, VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import { ulid } from 'ulid';
import type { LiveViewStore } from './computer-view-store.js';
import { isComputerPackagesRoute } from './computer-packages.js';
import { COMPUTER_RPC_TIMEOUT_MS, awaitRunning } from './computer-wake.js';
import type { WakeClock } from './computer-wake.js';
import { sendUpstreamError } from './upstream-errors.js';

/** Path of an agent's computer status (GET); capture 1 is the agent id. */
export const AGENT_COMPUTER_PATH = /^\/v1\/agents\/([^/]+)\/computer$/;
/** Path of an agent's own computer (DELETE); capture 1 is the agent id. */
export const OWN_COMPUTER_PATH = /^\/v1\/agents\/([^/]+)\/computer\/own$/;
/** Path that issues a stream ticket (POST); capture 1 is the agent id. */
export const VIEW_TICKET_PATH = /^\/v1\/agents\/([^/]+)\/computer\/view-ticket$/;

/** Dependencies of the computer routes. */
export interface ComputerDeps {
  agents: Client<typeof Agents>;
  /** Computer Runtime client; absent when COMPUTER_URL is unset (routes answer 503). */
  computer?: Client<typeof Computer> | undefined;
  /** HMAC key of view tickets; absent when COMPUTER_TICKET_SECRET is unset (routes answer 503). */
  computerTicketSecret?: string | undefined;
  /** False when no real VM driver is deployed; undefined counts as available (tests). */
  computerVmsAvailable?: boolean | undefined;
  /** Clock in epoch milliseconds (tests). */
  now?: (() => number) | undefined;
  /** Pause while the VM wakes (tests). */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Shared live-view state, where a take_over records the viewer that holds input. */
  liveView?: LiveViewStore | undefined;
  /** Receives warnings the routes cannot answer with (e.g. a failed rollback). */
  logger?: Logger | undefined;
}

/** What a view ticket binds: the user, the agent and its VM, a nonce and an expiry. */
export interface TicketClaims {
  /** User id. */
  u: string;
  /** Agent id. */
  a: string;
  /** VM id the ticket was issued for. */
  vm: string;
  /** Single-use nonce, recorded in Postgres when the ticket is redeemed. */
  n: string;
  /** Expiry, epoch seconds. */
  exp: number;
  /** Id of the viewer (tab) the ticket opens; becomes its `computer.view_session` id. */
  s?: string;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const NONCE_BYTES = 16;
const MS_PER_SECOND = 1000;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const RPC = { timeoutMs: COMPUTER_RPC_TIMEOUT_MS };

/**
 * Whether a request is one of the computer routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isComputerRoute(method: string | undefined, path: string): boolean {
  if (AGENT_COMPUTER_PATH.test(path)) return method === 'GET';
  if (OWN_COMPUTER_PATH.test(path)) return method === 'DELETE';
  return VIEW_TICKET_PATH.test(path) ? method === 'POST' : isComputerPackagesRoute(method, path);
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
    (c.s === undefined || typeof c.s === 'string') &&
    typeof c.exp === 'number'
  );
}

/**
 * Verify a ticket's signature and expiry. Single use is enforced by the stream gateway through the
 * shared `computer.view_ticket_redemption` table, so it holds across Platform API replicas.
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
  /** The agent's own VM, when the runtime reports one next to a shared placement. */
  ownComputer?: { state: VmState; lastActiveAt: bigint } | undefined;
}

const OWN_STATES: Partial<Record<VmState, OwnComputerState>> = {
  [VmState.RUNNING]: 'running',
  [VmState.STARTING]: 'waking',
  [VmState.PAUSED]: 'asleep',
  [VmState.HIBERNATED]: 'asleep',
};

function ownStatus({ ownComputer: own }: RuntimeStatus): { own_computer?: OwnComputer } {
  if (own === undefined) return {};
  const state = OWN_STATES[own.state] ?? 'offline';
  return { own_computer: { state, last_active_at: Math.max(0, Number(own.lastActiveAt)) } };
}

const baseStatus = (s: RuntimeStatus) => ({
  ...ownStatus(s),
  eta_seconds: Math.max(0, s.etaSeconds),
  lock_version: Math.max(0, s.lockVersion),
});

/**
 * Map the Computer Runtime's VM state and lock to what the viewer sees.
 * @param s - runtime status.
 */
export function toViewStatus(s: RuntimeStatus): ComputerStatus {
  const base = baseStatus(s);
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

/** A desktop's VM and input lock, as the runtime reports them; `vmId` is empty without a VM. */
export interface DesktopStatus extends RuntimeStatus {
  vmId: string;
}

/**
 * Read the VM that hosts an agent's desktop together with the agent's own input lock. The Computer
 * Runtime resolves which VM that is from the agent's settings; the caller never names one. A shared
 * VM's status carries no per-agent lock, so that comes from GetControl.
 * @param computer - Computer Runtime client.
 * @param userId - owner.
 * @param agentId - agent.
 * @param allowNoVm - answer a VM that was never started (reported only next to an own VM) with an
 *   empty `vmId`; otherwise it throws ConnectError NotFound, as when there is no own VM.
 */
export async function getDesktopStatus(
  computer: Client<typeof Computer>,
  userId: string,
  agentId: string,
  allowNoVm = false,
): Promise<DesktopStatus> {
  const vm = await computer.getStatus({ userId, agentId }, RPC);
  const { vmId, state, etaSeconds, ownComputer } = vm;
  if (vmId === '' && !allowNoVm) throw new ConnectError('vm_not_found', Code.NotFound);
  if (vm.kind !== VmKind.SHARED || vmId === '') {
    return { vmId, state, etaSeconds, lock: vm.lock, lockVersion: vm.lockVersion, ownComputer };
  }
  const { lock, lockVersion } = await computer.getControl({ userId, agentId }, RPC);
  return { vmId, state, etaSeconds, lock, lockVersion, ownComputer };
}

/** Status of a desktop whose VM was never started: asleep, to be woken by the first view. */
const NEVER_STARTED: ComputerStatus = { state: 'asleep', eta_seconds: 0, lock_version: 0 };
/** Status of a deployment without a real VM driver: no agent computer can run. */
export const NOT_AVAILABLE: ComputerStatus = {
  state: 'offline',
  eta_seconds: 0,
  lock_version: 0,
  available: false,
};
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
    const st = await getDesktopStatus(computer, userId, agentId, true);
    return st.vmId === '' ? { ...NEVER_STARTED, ...ownStatus(st) } : toViewStatus(st);
  } catch (err) {
    return err instanceof ConnectError && err.code === Code.NotFound ? NEVER_STARTED : UNREACHABLE;
  }
}

/** Result of an ownership check. */
export type Ownership = 'owned' | 'not_found' | { unavailable: unknown };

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
    return err instanceof ConnectError && err.code === Code.NotFound
      ? 'not_found'
      : { unavailable: err };
  }
}

/**
 * Send the error for a caller who does not own the agent: 404 when the registry says so, else
 * 503 (unavailable, with Retry-After) or 502 `registry_unavailable`.
 * @param owned - result of {@link checkOwnership}.
 * @param res - response.
 * @returns true when the caller owns the agent and nothing was sent.
 */
export function answerOwnership(owned: Ownership, res: ServerResponse): boolean {
  if (owned === 'owned') return true;
  if (owned === 'not_found') sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
  else sendUpstreamError(res, owned.unavailable, 'registry_unavailable');
  return false;
}

function failTicket(err: unknown, res: ServerResponse): void {
  const code = err instanceof ConnectError ? err.code : undefined;
  if (code === Code.NotFound) return sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
  if (code === Code.FailedPrecondition) {
    return sendError(res, HTTP_CONFLICT, 'computer_not_ready', 'computer cannot start now');
  }
  sendUpstreamError(res, err, 'computer_unavailable');
}

async function issueTicket(
  computer: Client<typeof Computer>,
  secret: string,
  clock: WakeClock,
  ids: { userId: string; agentId: string },
  res: ServerResponse,
): Promise<void> {
  try {
    const vm = await awaitRunning(computer, ids, clock);
    const exp = Math.floor(clock.now() / MS_PER_SECOND) + COMPUTER_VIEW_TICKET_TTL_SECONDS;
    const n = randomBytes(NONCE_BYTES).toString('base64url');
    const viewerId = ulid();
    const claims = { u: ids.userId, a: ids.agentId, vm: vm.vmId, n, exp, s: viewerId };
    const ticket = signTicket(secret, claims);
    const body: ComputerViewTicket = {
      ticket,
      expires_in: COMPUTER_VIEW_TICKET_TTL_SECONDS,
      viewer_id: viewerId,
    };
    sendJson(res, HTTP_OK, body);
  } catch (err) {
    failTicket(err, res);
  }
}

/** Send the error for a caller who does not own the agent; true when it did. Exported for the own-computer route. */
export async function refuseNonOwner(
  deps: ComputerDeps,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<boolean> {
  return !answerOwnership(await checkOwnership(deps.agents, userId, agentId), res);
}

/**
 * Answer a computer route on a deployment without a real VM driver: non-owners get the usual
 * 404, ticket requests a 503 `computer_unavailable`, and status reads `offline` + `available: false`.
 * @param deps - registry client (for the owner check).
 * @param userId - authenticated caller.
 * @param agentId - agent from the path.
 * @param method - HTTP method.
 * @param res - response.
 */
async function answerNoVms(
  deps: ComputerDeps,
  userId: string,
  agentId: string,
  method: string | undefined,
  res: ServerResponse,
): Promise<void> {
  if (await refuseNonOwner(deps, userId, agentId, res)) return;
  if (method === 'POST') {
    return sendError(res, HTTP_UNAVAILABLE, 'computer_unavailable', 'no VM driver deployed yet');
  }
  sendJson(res, HTTP_OK, NOT_AVAILABLE);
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
  if (deps.computerVmsAvailable === false) return answerNoVms(deps, userId, agentId, method, res);
  if (computer === undefined || secret === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'computer_unavailable', 'computer not configured');
  }
  if (await refuseNonOwner(deps, userId, agentId, res)) return;
  if (method === 'POST') {
    const clock = { now: deps.now ?? Date.now, sleep: deps.sleep };
    return issueTicket(computer, secret, clock, { userId, agentId }, res);
  }
  sendJson(res, HTTP_OK, await readStatus(computer, userId, agentId));
}

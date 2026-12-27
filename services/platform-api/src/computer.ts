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
import {
  sendError,
  sendJson,
  HTTP_BAD_REQUEST,
  HTTP_CONFLICT,
  HTTP_NOT_FOUND,
  HTTP_OK,
  HTTP_UNAVAILABLE,
} from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import { ulid } from 'ulid';
import type { LiveViewStore } from './computer-view-store.js';
import { isComputerPackagesRoute } from './computer-packages.js';
import { COMPUTER_RPC_TIMEOUT_MS, awaitRunning } from './computer-wake.js';
import type { WakeClock } from './computer-wake.js';
import { sendUpstreamError } from './upstream-errors.js';

export const AGENT_COMPUTER_PATH = /^\/v1\/agents\/([^/]+)\/computer$/;
export const OWN_COMPUTER_PATH = /^\/v1\/agents\/([^/]+)\/computer\/own$/;
export const VIEW_TICKET_PATH = /^\/v1\/agents\/([^/]+)\/computer\/view-ticket$/;

export interface ComputerDeps {
  agents: Client<typeof Agents>;
  computer?: Client<typeof Computer> | undefined;
  computerTicketSecret?: string | undefined;
  computerVmsAvailable?: boolean | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  liveView?: LiveViewStore | undefined;
  logger?: Logger | undefined;
}

export interface TicketClaims {
  u: string;
  a: string;
  vm: string;
  n: string;
  exp: number;
  s?: string;
}

const NONCE_BYTES = 16;
const MS_PER_SECOND = 1000;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const RPC = { timeoutMs: COMPUTER_RPC_TIMEOUT_MS };

export function isComputerRoute(method: string | undefined, path: string): boolean {
  if (AGENT_COMPUTER_PATH.test(path)) return method === 'GET';
  if (OWN_COMPUTER_PATH.test(path)) return method === 'DELETE';
  return VIEW_TICKET_PATH.test(path) ? method === 'POST' : isComputerPackagesRoute(method, path);
}

const sign = (secret: string, body: string): Buffer =>
  createHmac('sha256', secret).update(body).digest();

export function signTicket(secret: string, claims: TicketClaims): string {
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${body}.${sign(secret, body).toString('base64url')}`;
}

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

export interface RuntimeStatus {
  state: VmState;
  lock: ControlLock;
  lockVersion: number;
  etaSeconds: number;
  ownComputer?: { state: VmState; lastActiveAt: bigint } | undefined;
}

const OWN_STATES: Partial<Record<VmState, OwnComputerState>> = {
  [VmState.RUNNING]: 'running',
  [VmState.STARTING]: 'waking',
  [VmState.PAUSED]: 'asleep',
  [VmState.HIBERNATED]: 'asleep',
  [VmState.ARCHIVED]: 'asleep',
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
    case VmState.ARCHIVED:
      return { ...base, state: 'asleep' };
    default:
      return { ...base, state: 'offline', eta_seconds: 0 };
  }
}

export interface DesktopStatus extends RuntimeStatus {
  vmId: string;
}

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

const NEVER_STARTED: ComputerStatus = { state: 'asleep', eta_seconds: 0, lock_version: 0 };
export const NOT_AVAILABLE: ComputerStatus = {
  state: 'offline',
  eta_seconds: 0,
  lock_version: 0,
  available: false,
};
const UNREACHABLE: ComputerStatus = { state: 'offline', eta_seconds: 0, lock_version: 0 };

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

export type Ownership = 'owned' | 'not_found' | { unavailable: unknown };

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

export async function refuseNonOwner(
  deps: ComputerDeps,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<boolean> {
  return !answerOwnership(await checkOwnership(deps.agents, userId, agentId), res);
}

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

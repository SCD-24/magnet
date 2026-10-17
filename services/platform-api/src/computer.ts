import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { COMPUTER_VIEW_TICKET_TTL_SECONDS } from '@magnet/api-contract';
import type { ComputerSettings, ComputerStatus, ComputerViewTicket } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { ControlLock, VmKind, VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { sendUpstreamError } from './upstream-errors.js';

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
  /**
   * Database pool that reads `computer.agent_settings` (per-agent isolation); absent means every
   * agent has the default settings (the user's shared VM).
   */
  pool?: pg.Pool | undefined;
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
  /** Single-use nonce, recorded in Postgres when the ticket is redeemed. */
  n: string;
  /** Expiry, epoch seconds. */
  exp: number;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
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

/** Settings of an agent whose owner never saved any: the shared VM, version 0. */
export const DEFAULT_COMPUTER_SETTINGS: ComputerSettings = {
  isolated: false,
  shared_enabled: false,
  version: 0,
};

/**
 * Read an agent's computer settings; the defaults when none were saved or no pool is configured.
 * Throws when the database fails, so callers never guess a VM kind.
 * @param pool - database pool; row-level security scopes the read to `userId`.
 * @param userId - owner.
 * @param agentId - agent.
 */
export async function readComputerSettings(
  pool: pg.Pool | undefined,
  userId: string,
  agentId: string,
): Promise<ComputerSettings> {
  if (pool === undefined) return DEFAULT_COMPUTER_SETTINGS;
  const r = await withUserContext(pool, userId, (c) =>
    c.query<ComputerSettings>(
      `SELECT isolated, shared_enabled, version FROM computer.agent_settings
       WHERE user_id = $1 AND agent_id = $2`,
      [userId, agentId],
    ),
  );
  return r.rows[0] ?? DEFAULT_COMPUTER_SETTINGS;
}

/**
 * Which VM hosts an agent's desktop: the user's one SHARED VM unless the agent is isolated.
 * Throws when the settings cannot be read (fail closed: never address the wrong VM).
 * @param pool - database pool holding `computer.agent_settings`; absent means the defaults.
 * @param userId - owner.
 * @param agentId - agent.
 */
export async function vmKindFor(
  pool: pg.Pool | undefined,
  userId: string,
  agentId: string,
): Promise<VmKind> {
  const s = await readComputerSettings(pool, userId, agentId);
  return s.isolated ? VmKind.ISOLATED : VmKind.SHARED;
}

/**
 * The ids of a lifecycle RPC (EnsureRunning, GetStatus, Sleep, Reset). The Computer Runtime keys a
 * shared VM by user alone and rejects an `agentId` for it; an isolated VM is keyed by the agent.
 * @param userId - owner.
 * @param agentId - agent.
 * @param kind - the agent's VM kind.
 */
export function lifecycleIds(
  userId: string,
  agentId: string,
  kind: VmKind,
): { userId: string; agentId: string; kind: VmKind } {
  return { userId, agentId: kind === VmKind.SHARED ? '' : agentId, kind };
}

/** A desktop's VM and input lock, as the runtime reports them. */
export interface DesktopStatus extends RuntimeStatus {
  vmId: string;
}

/**
 * Read the VM that hosts an agent's desktop together with the agent's own input lock. A shared VM
 * is addressed without the agent, so its status carries no per-agent lock; that comes from
 * GetControl.
 * @param computer - Computer Runtime client.
 * @param userId - owner.
 * @param agentId - agent.
 * @param kind - the agent's VM kind.
 */
export async function getDesktopStatus(
  computer: Client<typeof Computer>,
  userId: string,
  agentId: string,
  kind: VmKind,
): Promise<DesktopStatus> {
  const vm = await computer.getStatus(lifecycleIds(userId, agentId, kind));
  const { vmId, state, etaSeconds } = vm;
  if (kind !== VmKind.SHARED) {
    return { vmId, state, etaSeconds, lock: vm.lock, lockVersion: vm.lockVersion };
  }
  const control = await computer.getControl({ userId, agentId });
  return { vmId, state, etaSeconds, lock: control.lock, lockVersion: control.lockVersion };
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
 * @param pool - database pool holding the agent's computer settings (defaults when absent).
 */
export async function readStatus(
  computer: Client<typeof Computer>,
  userId: string,
  agentId: string,
  pool?: pg.Pool,
): Promise<ComputerStatus> {
  try {
    const kind = await vmKindFor(pool, userId, agentId);
    return toViewStatus(await getDesktopStatus(computer, userId, agentId, kind));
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
  now: number,
  ids: { userId: string; agentId: string },
  pool: pg.Pool | undefined,
  res: ServerResponse,
): Promise<void> {
  try {
    const kind = await vmKindFor(pool, ids.userId, ids.agentId);
    const vm = await computer.ensureRunning(lifecycleIds(ids.userId, ids.agentId, kind));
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
  return !answerOwnership(await checkOwnership(deps.agents, userId, agentId), res);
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
    const now = (deps.now ?? Date.now)();
    return issueTicket(computer, secret, now, { userId, agentId }, deps.pool, res);
  }
  sendJson(res, HTTP_OK, await readStatus(computer, userId, agentId, deps.pool));
}

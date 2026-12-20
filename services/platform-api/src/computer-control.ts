import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ComputerControlRequest } from '@magnet/api-contract';
import type { ComputerControlResponse } from '@magnet/api-contract';
import { ControlLock } from '@magnet/guard-proto';
import type { Computer } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { answerOwnership, checkOwnership } from './computer.js';
import type { ComputerDeps } from './computer.js';
import { createPgLiveViewStore } from './computer-view-store.js';
import { COMPUTER_RPC_TIMEOUT_MS } from './computer-wake.js';
import { sendUpstreamError } from './upstream-errors.js';

export const CONTROL_PATH = /^\/v1\/agents\/([^/]+)\/computer\/control$/;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 1024;
const noop = (): void => undefined;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export function isComputerControlRoute(method: string | undefined, path: string): boolean {
  return method === 'POST' && CONTROL_PATH.test(path);
}

interface RuntimeLock {
  lock: ControlLock;
  lockVersion: number;
  expiresAt: bigint | number;
}

export function toControlResponse(r: RuntimeLock): ComputerControlResponse {
  const user = r.lock === ControlLock.USER || r.lock === ControlLock.HANDOFF_PENDING;
  return {
    lock: user ? 'user' : 'agent',
    lock_version: Math.max(0, r.lockVersion),
    control_requested: r.lock === ControlLock.REQUESTED,
    expires_at: Math.max(0, Number(r.expiresAt)),
  };
}

async function conflict(
  computer: Client<typeof Computer>,
  ids: { userId: string; agentId: string },
  res: ServerResponse,
): Promise<void> {
  try {
    const current = toControlResponse(
      await computer.getControl(ids, { timeoutMs: COMPUTER_RPC_TIMEOUT_MS }),
    );
    sendError(res, HTTP_CONFLICT, 'lock_conflict', 'the lock changed; reload it', { current });
  } catch {
    sendError(res, HTTP_CONFLICT, 'lock_conflict', 'the lock changed; reload it');
  }
}

async function failControl(
  err: unknown,
  computer: Client<typeof Computer>,
  ids: { userId: string; agentId: string },
  res: ServerResponse,
): Promise<void> {
  const code = err instanceof ConnectError ? err.code : undefined;
  if (code === Code.Aborted) return conflict(computer, ids, res);
  if (code === Code.PermissionDenied || code === Code.NotFound) {
    return sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
  }
  if (code === Code.FailedPrecondition) {
    return sendError(res, HTTP_CONFLICT, 'lock_state', 'the lock cannot change that way now');
  }
  sendUpstreamError(res, err, 'computer_unavailable');
}

async function parseRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<ComputerControlRequest | undefined> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return undefined;
  const parsed = ComputerControlRequest.safeParse(raw);
  if (parsed.success) return parsed.data;
  sendError(res, HTTP_BAD_REQUEST, 'invalid_request', 'action and lock_version required');
  return undefined;
}

async function ownsAgent(
  deps: ComputerDeps,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<boolean> {
  return answerOwnership(await checkOwnership(deps.agents, userId, agentId), res);
}

async function recordHolder(
  deps: ComputerDeps,
  ids: { userId: string; agentId: string },
  body: ComputerControlRequest,
  next: RuntimeLock,
): Promise<void> {
  const { liveView, computer } = deps;
  if (liveView === undefined) return;
  if (body.action === 'hand_back') {
    await liveView.releaseInput(ids.userId, ids.agentId).catch(noop);
    return;
  }
  try {
    await liveView.openGrant(ids.userId, ids.agentId);
    await liveView.claimInput(ids.userId, ids.agentId, body.viewer_id);
  } catch (err) {
    await liveView.endGrant(ids.userId, ids.agentId).catch((e: unknown) => warnEndGrant(deps, e));
    const expectedVersion = next.lockVersion;
    await computer
      ?.releaseControl({ ...ids, expectedVersion }, { timeoutMs: COMPUTER_RPC_TIMEOUT_MS })
      .catch(noop);
    throw err;
  }
}

function warnEndGrant(deps: ComputerDeps, err: unknown): void {
  deps.logger?.warn(
    { event: 'computer_control.end_grant_failed', err: String(err) },
    'ending the take-over grant failed',
  );
}

export function withLiveView<T extends ComputerDeps & { pool: pg.Pool }>(deps: T): T {
  return { ...deps, liveView: createPgLiveViewStore(deps.pool) };
}

async function handBack(
  deps: ComputerDeps,
  computer: Client<typeof Computer>,
  req: { userId: string; agentId: string; expectedVersion: number },
): Promise<RuntimeLock> {
  try {
    await deps.liveView?.endGrant(req.userId, req.agentId);
  } catch (err) {
    warnEndGrant(deps, err);
    throw new ConnectError('control grant store unavailable', Code.Unavailable);
  }
  return computer.releaseControl(req, { timeoutMs: COMPUTER_RPC_TIMEOUT_MS });
}

async function applyControl(
  deps: ComputerDeps,
  computer: Client<typeof Computer>,
  ids: { userId: string; agentId: string },
  body: ComputerControlRequest,
  res: ServerResponse,
): Promise<void> {
  const expectedVersion = body.lock_version;
  try {
    const next =
      body.action === 'take_over'
        ? await computer.acquireControl(
            { ...ids, expectedVersion },
            { timeoutMs: COMPUTER_RPC_TIMEOUT_MS },
          )
        : await handBack(deps, computer, { ...ids, expectedVersion });
    await recordHolder(deps, ids, body, next);
    sendJson(res, HTTP_OK, toControlResponse(next));
  } catch (err) {
    await failControl(err, computer, ids, res);
  }
}

export async function handleComputerControl(
  deps: ComputerDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const agentId = CONTROL_PATH.exec(path)?.[1] ?? '';
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  const { computer } = deps;
  if (computer === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'computer_unavailable', 'computer not configured');
  }
  const body = await parseRequest(req, res);
  if (body === undefined || !(await ownsAgent(deps, userId, agentId, res))) return;
  await applyControl(deps, computer, { userId, agentId }, body, res);
}

import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import { DeleteOwnComputerReason } from '@magnet/guard-proto';
import { sendError } from '@magnet/service-kit';
import { OWN_COMPUTER_PATH, refuseNonOwner } from './computer.js';
import type { ComputerDeps } from './computer.js';
import { sendUpstreamError } from './upstream-errors.js';

const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const RUNTIME_DEADLINE_LEASES = 3;
const RUNTIME_CLAIM_TIMEOUT_MS = 300_000;
const RUNTIME_DESTROY_BOUND_MS = RUNTIME_DEADLINE_LEASES * RUNTIME_CLAIM_TIMEOUT_MS;
const DELETE_MARGIN_MS = 10_000;
export const OWN_COMPUTER_DELETE_TIMEOUT_MS = RUNTIME_DESTROY_BOUND_MS + DELETE_MARGIN_MS;

function failDelete(err: unknown, res: ServerResponse): void {
  if (err instanceof ConnectError && err.code === Code.FailedPrecondition) {
    return sendError(res, HTTP_CONFLICT, 'own_computer_in_use', 'the own computer is in use');
  }
  sendUpstreamError(res, err, 'computer_unavailable');
}

export async function handleComputerOwnDelete(
  deps: ComputerDeps,
  userId: string,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const agentId = OWN_COMPUTER_PATH.exec(path)?.[1] ?? '';
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  if (await refuseNonOwner(deps, userId, agentId, res)) return;
  const { computer } = deps;
  if (deps.computerVmsAvailable === false || computer === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'computer_unavailable', 'no computer available');
  }
  try {
    const reason = DeleteOwnComputerReason.UNUSED;
    const opts = { timeoutMs: OWN_COMPUTER_DELETE_TIMEOUT_MS };
    await computer.deleteOwnComputer({ userId, agentId, reason }, opts);
    res.writeHead(HTTP_NO_CONTENT).end();
  } catch (err) {
    failDelete(err, res);
  }
}

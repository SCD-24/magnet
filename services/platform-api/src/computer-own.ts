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
/** The runtime's `DEADLINE_LEASES` (services/computer-runtime/src/lifecycle/lease.rs). */
const RUNTIME_DEADLINE_LEASES = 3;
/** The runtime's `DEFAULT_VM_CLAIM_TIMEOUT_SECS` (services/computer-runtime/src/config.rs). */
const RUNTIME_CLAIM_TIMEOUT_MS = 300_000;
/** The runtime's bound on a destroy: it abandons a leased driver call after 3 claim timeouts. */
const RUNTIME_DESTROY_BOUND_MS = RUNTIME_DEADLINE_LEASES * RUNTIME_CLAIM_TIMEOUT_MS;
/** Time past that bound for the runtime to delete the row and answer. */
const DELETE_MARGIN_MS = 10_000;
/** Deadline of DeleteOwnComputer: a destroy may take the runtime's whole bound, not 5 s. */
export const OWN_COMPUTER_DELETE_TIMEOUT_MS = RUNTIME_DESTROY_BOUND_MS + DELETE_MARGIN_MS;

function failDelete(err: unknown, res: ServerResponse): void {
  if (err instanceof ConnectError && err.code === Code.FailedPrecondition) {
    return sendError(res, HTTP_CONFLICT, 'own_computer_in_use', 'the own computer is in use');
  }
  sendUpstreamError(res, err, 'computer_unavailable');
}

/**
 * Handle `DELETE /v1/agents/:id/computer/own`: delete the agent's own (isolated) VM once its
 * settings no longer use it. 204 on success (also when there was none), 409 `own_computer_in_use`
 * while the settings still say isolated, 503 with Retry-After while the runtime is busy or
 * unreachable. Only the agent's owner is served; anyone else gets the usual 404.
 * @param deps - registry and Computer Runtime clients.
 * @param userId - authenticated caller.
 * @param path - request path.
 * @param res - response.
 */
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

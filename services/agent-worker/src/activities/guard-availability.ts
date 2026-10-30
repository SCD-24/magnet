import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import type { GuardClient } from '../guard/client.js';
import type { ToolContext } from './tools.js';

/**
 * Guard resolver for a worker started without a Guard connection.
 * @throws a nonRetryable `GuardNotConfigured` ApplicationFailure, always.
 */
export function guardNotConfigured(): GuardClient {
  const type = WORKER_FAILURE_TYPES.guardNotConfigured;
  throw ApplicationFailure.nonRetryable('Guard is not configured', type);
}

/** Returned by {@link withGuardOrUnavailable} when the agent has no usable Guard client. */
export const GUARD_UNAVAILABLE = Symbol('guard.unavailable');

function isUnavailable(err: unknown): err is ApplicationFailure {
  return (
    err instanceof ApplicationFailure &&
    (err.type === WORKER_FAILURE_TYPES.guardNotConfigured ||
      err.type === WORKER_FAILURE_TYPES.missingAgentSvid)
  );
}

/**
 * Run `use` with the agent's Guard client. Resolving the client (file-based certs) or using it
 * (SPIRE waits for the SVID inside the call) can fail because the worker has no Guard connection
 * or the agent no SVID: that is logged as `guard.unavailable` and yields {@link GUARD_UNAVAILABLE};
 * any other error is rethrown.
 */
export async function withGuardOrUnavailable<T>(
  ctx: ToolContext,
  use: (guard: GuardClient) => Promise<T>,
): Promise<T | typeof GUARD_UNAVAILABLE> {
  try {
    return await use(ctx.guardFor(ctx.agentId));
  } catch (err) {
    if (!isUnavailable(err)) throw err;
    const { taskId, agentId } = ctx;
    ctx.logger?.warn({ taskId, agentId, type: err.type, error: err.message }, 'guard.unavailable');
    return GUARD_UNAVAILABLE;
  }
}

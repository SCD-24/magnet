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

/**
 * The agent's Guard client, or undefined when the worker has no Guard connection or the agent
 * no SVID (logged as `guard.unavailable`); any other resolution error is rethrown.
 */
export function guardClientOrUnavailable(ctx: ToolContext): GuardClient | undefined {
  try {
    return ctx.guardFor(ctx.agentId);
  } catch (err) {
    const unavailable =
      err instanceof ApplicationFailure &&
      (err.type === WORKER_FAILURE_TYPES.guardNotConfigured ||
        err.type === WORKER_FAILURE_TYPES.missingAgentSvid);
    if (!unavailable) throw err;
    const { taskId, agentId } = ctx;
    ctx.logger?.warn({ taskId, agentId, type: err.type, error: err.message }, 'guard.unavailable');
    return undefined;
  }
}

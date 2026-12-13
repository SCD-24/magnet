import { isComputerTool } from '../computer/client.js';
import { isJsonObject } from './builtin-calls.js';
import type { ComputerAllow } from './computer-allow.js';
import { withGuardOrUnavailable } from './guard-availability.js';
import type { ToolContext } from './tools.js';

/**
 * Close the secret windows of an `exec` that named a secret, under the id it was proposed with.
 * A failed close is logged (the secret name is no value) and never fails the tool result: the
 * window still expires at its TTL. A call without `with_secret` closes nothing.
 */
export async function closeExecWindows(ctx: ToolContext, a: ComputerAllow): Promise<void> {
  const secret = execSecretName(a);
  if (secret === undefined) return;
  const { taskId, agentId } = ctx;
  try {
    // No Guard client (guard.unavailable, logged there) leaves the window to its TTL.
    await withGuardOrUnavailable(ctx, (guard) =>
      guard.closeSecretWindows({ taskId, execId: a.requestId }),
    );
  } catch (err) {
    const error = err instanceof Error ? err.message : 'unknown';
    const fields = { taskId, agentId, requestId: a.requestId, secret, error };
    ctx.logger?.warn(fields, 'secret_window.close_failed');
  }
}

/** The `with_secret` of an `exec` call; undefined for any other call, or when it is absent. */
function execSecretName(a: ComputerAllow): string | undefined {
  if (!isComputerTool(a.tool.toolRef) || a.tool.action !== 'exec') return undefined;
  const input = a.call.input;
  if (!isJsonObject(input) || !('with_secret' in input)) return undefined;
  return typeof input.with_secret === 'string' ? input.with_secret : '';
}

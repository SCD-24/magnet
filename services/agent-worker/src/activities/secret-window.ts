import { isComputerTool } from '../computer/client.js';
import { isJsonObject } from './builtin-calls.js';
import type { ComputerAllow } from './computer-allow.js';
import { withGuardOrUnavailable } from './guard-availability.js';
import type { ToolContext } from './tools.js';

export async function closeExecWindows(ctx: ToolContext, a: ComputerAllow): Promise<void> {
  const secret = execSecretName(a);
  if (secret === undefined) return;
  const { taskId, agentId } = ctx;
  try {
    await withGuardOrUnavailable(ctx, (guard) =>
      guard.closeSecretWindows({ taskId, execId: a.requestId }),
    );
  } catch (err) {
    const error = err instanceof Error ? err.message : 'unknown';
    const fields = { taskId, agentId, requestId: a.requestId, secret, error };
    ctx.logger?.warn(fields, 'secret_window.close_failed');
  }
}

function execSecretName(a: ComputerAllow): string | undefined {
  if (!isComputerTool(a.tool.toolRef) || a.tool.action !== 'exec') return undefined;
  const input = a.call.input;
  if (!isJsonObject(input) || !('with_secret' in input)) return undefined;
  return typeof input.with_secret === 'string' ? input.with_secret : '';
}

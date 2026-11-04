import type { ActionOutcome } from '@magnet/guard-proto';
import type { AgentTool } from '@magnet/runtime-contracts';
import type { ExecuteInput } from '../computer/client.js';
import type { Call, ToolContext } from './tools.js';

/** The files action that opens a chat attachment. */
export const VIEW_ACTION = 'view';
/** Tool result when a view replays even under a fresh request id: its content is not here. */
export const VIEW_REPLAYED_TEXT =
  'already_executed: the file could not be read this time; call view again';

/** A computer or files action the Guard allowed, on its way to the Computer Runtime. */
export interface ComputerAllow {
  call: Call;
  requestId: string;
  out: ActionOutcome;
  resumed: boolean;
  tool: AgentTool;
  /** True once the action was re-proposed; a second expiry or replay is an error. */
  retried: boolean;
}

/**
 * The runtime request of an allowed action.
 * @param ctx - step context.
 * @param a - the allowed action.
 * @returns the fields the runtime executes and re-checks.
 */
export function executeInput(ctx: ToolContext, a: ComputerAllow): ExecuteInput {
  return {
    decisionId: a.out.decisionId,
    requestId: a.requestId,
    taskId: ctx.taskId,
    userId: ctx.userId,
    agentId: ctx.agentId,
    toolRef: a.tool.toolRef,
    arguments: a.call.input,
    destination: a.tool.destination,
    credentialHandle: a.tool.credentialHandle,
    executionToken: a.out.executionToken,
  };
}

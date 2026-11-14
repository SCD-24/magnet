import type { ActionOutcome } from '@magnet/guard-proto';
import type { AgentTool } from '@magnet/runtime-contracts';
import { isFilesTool, type ExecuteInput } from '../computer/client.js';
import type { Call, ToolContext } from './tools.js';
import { MAX_COMPUTER_TEXT_CHARS, MAX_TOOL_RESULT_CHARS } from './untrusted-output.js';
import { settle, type Settled } from './worker-outcome.js';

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

/**
 * Settle the runtime result of an allowed action. A files@1 result is computer text (a read or
 * search page is up to MAX_READ_CHARS, 24,000, in the Computer Runtime), so it is cut at
 * MAX_COMPUTER_TEXT_CHARS; any other keeps MAX_TOOL_RESULT_CHARS.
 * @param a - the allowed action.
 * @param result - the runtime result bytes.
 * @returns the settled outcome.
 */
export function settleRuntime(a: ComputerAllow, result: Uint8Array): Settled {
  const max = isFilesTool(a.tool.toolRef) ? MAX_COMPUTER_TEXT_CHARS : MAX_TOOL_RESULT_CHARS;
  return settle(a.call, a.requestId, a.out, a.resumed, result, max);
}

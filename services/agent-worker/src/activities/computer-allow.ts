import type { ActionOutcome } from '@magnet/guard-proto';
import type { AgentTool } from '@magnet/runtime-contracts';
import { isFilesTool, type ExecuteInput } from '../computer/client.js';
import type { Call, ToolContext } from './tools.js';
import { MAX_COMPUTER_TEXT_CHARS, MAX_TOOL_RESULT_CHARS } from './untrusted-output.js';
import { settle, type Settled } from './worker-outcome.js';

export const VIEW_ACTION = 'view';
export const VIEW_REPLAYED_TEXT =
  'already_executed: the file could not be read this time; call view again';

export interface ComputerAllow {
  call: Call;
  requestId: string;
  out: ActionOutcome;
  resumed: boolean;
  tool: AgentTool;
  retried: boolean;
}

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

export function settleRuntime(a: ComputerAllow, result: Uint8Array): Settled {
  const max = isFilesTool(a.tool.toolRef) ? MAX_COMPUTER_TEXT_CHARS : MAX_TOOL_RESULT_CHARS;
  return settle(a.call, a.requestId, a.out, a.resumed, result, max);
}

import {
  AGENT_MESSAGE_TOOL_NAME,
  AGENT_MESSAGE_TOOL_REF,
  DELEGATE_TOOL_NAME,
  DELEGATE_TOOL_REF,
  originField,
} from '@magnet/runtime-contracts';
import type { AgentMessageCall, DelegateCall, JsonValue } from '@magnet/runtime-contracts';
import type { ToolBatch, ToolContext, ToolUseBlock } from './tools.js';

const INVALID_INPUT_TEXT = 'invalid tool input';

/** Whether a value is a plain JSON object. */
export function isJsonObject(input: unknown): input is { [key: string]: JsonValue } {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

/** Whether a tool use is the built-in tool `name`/`ref` offered to this step. */
function isOffered(ctx: ToolContext, use: ToolUseBlock, name: string, ref: string): boolean {
  return use.name === name && ctx.tools.some((t) => t.modelName === name && t.toolRef === ref);
}

/** A message call carrying the round's taint, which the runtime puts on its Guard proposal. */
function messageCall(
  ctx: ToolContext,
  toolUseId: string,
  input: { [key: string]: JsonValue },
): AgentMessageCall {
  const taint = ctx.taint ?? [];
  return { toolUseId, requestId: ctx.newRequestId(), input, taint, ...originField(ctx.origin) };
}

/** A delegate call carrying the round's taint, which the runtime puts on its Guard proposal. */
function delegateCall(
  ctx: ToolContext,
  toolUseId: string,
  input: { [key: string]: JsonValue },
): DelegateCall {
  const taint = ctx.taint ?? [];
  return { toolUseId, requestId: ctx.newRequestId(), input, taint, ...originField(ctx.origin) };
}

/**
 * Collect a send_agent_message or delegate_task use into the batch instead of proposing it: the
 * runtime proposes and runs both. A non-object input is answered with an error result.
 * @param ctx - step context.
 * @param use - the tool_use block.
 * @param batch - batch being filled.
 * @returns true when the use was one of these built-ins and is handled.
 */
export function collectBuiltinCall(ctx: ToolContext, use: ToolUseBlock, batch: ToolBatch): boolean {
  const message = isOffered(ctx, use, AGENT_MESSAGE_TOOL_NAME, AGENT_MESSAGE_TOOL_REF);
  if (!message && !isOffered(ctx, use, DELEGATE_TOOL_NAME, DELEGATE_TOOL_REF)) return false;
  if (!isJsonObject(use.input)) {
    const content = INVALID_INPUT_TEXT;
    batch.results.push({ type: 'tool_result', toolUseId: use.id, content, isError: true });
  } else if (message) {
    batch.messageCalls.push(messageCall(ctx, use.id, use.input));
  } else {
    batch.delegateCalls.push(delegateCall(ctx, use.id, use.input));
  }
  return true;
}

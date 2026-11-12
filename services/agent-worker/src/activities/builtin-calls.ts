import {
  AGENT_MESSAGE_TOOL_NAME,
  AGENT_MESSAGE_TOOL_REF,
  DELEGATE_TOOL_NAME,
  DELEGATE_TOOL_REF,
  originField,
  SPAWN_SUBAGENT_TOOL_NAME,
  SPAWN_SUBAGENT_TOOL_REF,
  spawnToolInputSchema,
} from '@magnet/runtime-contracts';
import type {
  AgentMessageCall,
  DelegateCall,
  JsonValue,
  SpawnCall,
} from '@magnet/runtime-contracts';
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

/** A spawn call carrying the round's taint, which the runtime puts on its Guard proposal. */
function spawnCall(
  ctx: ToolContext,
  toolUseId: string,
  input: { [key: string]: JsonValue },
): SpawnCall {
  const taint = ctx.taint ?? [];
  return { toolUseId, requestId: ctx.newRequestId(), input, taint, ...originField(ctx.origin) };
}

/**
 * Why a spawn_subagent input is refused, naming the first failing field and the schema's rule so
 * the model can correct it; undefined when the input is valid. Built only from the issue's path
 * and message, which the schema defines: the model-written value is never repeated.
 */
function spawnInputProblem(input: unknown): string | undefined {
  if (!isJsonObject(input)) return INVALID_INPUT_TEXT;
  const parsed = spawnToolInputSchema.safeParse(input);
  if (parsed.success) return undefined;
  const issue = parsed.error.issues[0];
  if (issue === undefined) return INVALID_INPUT_TEXT;
  const field = issue.path.length === 0 ? [] : [issue.path.join('.')];
  return [INVALID_INPUT_TEXT, ...field, issue.message].join(': ');
}

/** Collect a spawn_subagent use: invalid input is an error result; otherwise a call for the workflow. */
function collectSpawn(ctx: ToolContext, use: ToolUseBlock, batch: ToolBatch): void {
  const problem = spawnInputProblem(use.input);
  if (ctx.spawnRefusal !== undefined) {
    const content = ctx.spawnRefusal;
    batch.results.push({ type: 'tool_result', toolUseId: use.id, content, isError: true });
  } else if (problem !== undefined || !isJsonObject(use.input)) {
    const content = problem ?? INVALID_INPUT_TEXT;
    batch.results.push({ type: 'tool_result', toolUseId: use.id, content, isError: true });
  } else {
    batch.spawnCalls.push(spawnCall(ctx, use.id, use.input));
  }
}

/**
 * Collect a send_agent_message, delegate_task or spawn_subagent use into the batch instead of proposing it: the
 * runtime proposes and runs both. A non-object input is answered with an error result.
 * @param ctx - step context.
 * @param use - the tool_use block.
 * @param batch - batch being filled.
 * @returns true when the use was one of these built-ins and is handled.
 */
export function collectBuiltinCall(ctx: ToolContext, use: ToolUseBlock, batch: ToolBatch): boolean {
  if (isOffered(ctx, use, SPAWN_SUBAGENT_TOOL_NAME, SPAWN_SUBAGENT_TOOL_REF)) {
    collectSpawn(ctx, use, batch);
    return true;
  }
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

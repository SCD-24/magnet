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

export function isJsonObject(input: unknown): input is { [key: string]: JsonValue } {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function isOffered(ctx: ToolContext, use: ToolUseBlock, name: string, ref: string): boolean {
  return use.name === name && ctx.tools.some((t) => t.modelName === name && t.toolRef === ref);
}

function messageCall(
  ctx: ToolContext,
  toolUseId: string,
  input: { [key: string]: JsonValue },
): AgentMessageCall {
  const taint = ctx.taint ?? [];
  return { toolUseId, requestId: ctx.newRequestId(), input, taint, ...originField(ctx.origin) };
}

function delegateCall(
  ctx: ToolContext,
  toolUseId: string,
  input: { [key: string]: JsonValue },
): DelegateCall {
  const taint = ctx.taint ?? [];
  return { toolUseId, requestId: ctx.newRequestId(), input, taint, ...originField(ctx.origin) };
}

function spawnCall(
  ctx: ToolContext,
  toolUseId: string,
  input: { [key: string]: JsonValue },
): SpawnCall {
  const taint = ctx.taint ?? [];
  return { toolUseId, requestId: ctx.newRequestId(), input, taint, ...originField(ctx.origin) };
}

function spawnInputProblem(input: unknown): string | undefined {
  if (!isJsonObject(input)) return INVALID_INPUT_TEXT;
  const parsed = spawnToolInputSchema.safeParse(input);
  if (parsed.success) return undefined;
  const issue = parsed.error.issues[0];
  if (issue === undefined) return INVALID_INPUT_TEXT;
  const field = issue.path.length === 0 ? [] : [issue.path.join('.')];
  return [INVALID_INPUT_TEXT, ...field, issue.message].join(': ');
}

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

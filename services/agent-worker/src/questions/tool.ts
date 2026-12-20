import type { ToolContext, ToolResultBlock, ToolUseBlock } from '../activities/tools.js';
import type { Settled } from '../activities/worker-outcome.js';
import {
  QUESTION_CHANNEL_NOT_AVAILABLE_TEXT,
  QUESTION_FAILED_TEXT,
  QUESTION_NOT_AVAILABLE_TEXT,
  askQuestion,
} from './ask.js';

export const ASK_USER_TOOL_PREFIX = 'ask_user@';

export const QUESTION_ASKED_TEXT = 'question asked; waiting for the answer';

export const ASK_ALONE_TEXT =
  'invalid: ask_user must be the only tool call of its round; call it again on its own';

export interface QuestionCall {
  toolUseId: string;
  questionId: string;
  expiresAt: string;
}

export function isAskUserTool(toolRef: string): boolean {
  return toolRef.startsWith(ASK_USER_TOOL_PREFIX);
}

function isAskUse(ctx: ToolContext, use: ToolUseBlock): boolean {
  const tool = ctx.tools.find((t) => t.modelName === use.name);
  return tool !== undefined && isAskUserTool(tool.toolRef);
}

export function crowdedAskIds(ctx: ToolContext, uses: readonly ToolUseBlock[]): Set<string> {
  if (uses.length <= 1) return new Set();
  return new Set(uses.filter((u) => isAskUse(ctx, u)).map((u) => u.id));
}

function errorResult(toolUseId: string, content: string): ToolResultBlock {
  return { type: 'tool_result', toolUseId, content, isError: true };
}

export function askAloneResult(toolUseId: string): ToolResultBlock {
  return errorResult(toolUseId, ASK_ALONE_TEXT);
}

interface AllowedAsk {
  call: { toolUseId: string; input: unknown };
  requestId: string;
}

export async function runAskUserCall(ctx: ToolContext, a: AllowedAsk): Promise<Settled> {
  const { toolUseId } = a.call;
  if (ctx.unattended === true)
    return { result: errorResult(toolUseId, QUESTION_NOT_AVAILABLE_TEXT) };
  if (ctx.threadId === undefined)
    return { result: errorResult(toolUseId, QUESTION_NOT_AVAILABLE_TEXT) };
  if (ctx.replySurface === 'channel')
    return { result: errorResult(toolUseId, QUESTION_CHANNEL_NOT_AVAILABLE_TEXT) };
  const scope = {
    ...{ userId: ctx.userId, agentId: ctx.agentId, taskId: ctx.taskId },
    threadId: ctx.threadId,
    requestId: a.requestId,
  };
  const input = typeof a.call.input === 'object' && a.call.input !== null ? a.call.input : {};
  const out = await askQuestion({ pool: ctx.pool }, scope, input as Record<string, unknown>);
  if (!out.ok) return { result: errorResult(toolUseId, out.text) };
  if (out.result.expires_at === undefined) {
    return { result: errorResult(toolUseId, QUESTION_FAILED_TEXT) };
  }
  return {
    question: { toolUseId, questionId: out.result.question_id, expiresAt: out.result.expires_at },
  };
}

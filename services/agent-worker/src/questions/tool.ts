/**
 * The worker side of the `ask_user` tool (#972). The Guard only decides (`ask_user@1:ask` is
 * worker-executed); after an ALLOW the worker writes the `question.asked` event with
 * {@link askQuestion} and the step suspends as `awaiting_question`. The call is answered by the
 * runtime, which resumes the step with a tool result for it in `state.completed` once the user
 * answers or the question expires, so the call is never left in `state.pending`.
 */
import type { ToolContext, ToolResultBlock, ToolUseBlock } from '../activities/tools.js';
import type { Settled } from '../activities/worker-outcome.js';
import {
  QUESTION_CHANNEL_NOT_AVAILABLE_TEXT,
  QUESTION_FAILED_TEXT,
  QUESTION_NOT_AVAILABLE_TEXT,
  askQuestion,
} from './ask.js';

/** Tool ref prefix of the first-party `ask_user` tool. */
export const ASK_USER_TOOL_PREFIX = 'ask_user@';

/** What the tool.outcome of an ask records: the call's result arrives later, from the runtime. */
export const QUESTION_ASKED_TEXT = 'question asked; waiting for the answer';

/** Tool error for an ask that shares its round with other tool calls. */
export const ASK_ALONE_TEXT =
  'invalid: ask_user must be the only tool call of its round; call it again on its own';

/** A question the step asked and waits on: what the workflow needs to wait and to answer the call. */
export interface QuestionCall {
  /** The ask call's tool_use id: the runtime answers it with a tool_result for this id. */
  toolUseId: string;
  /** The question id (the Guard request id of the ask). */
  questionId: string;
  /** ISO time after which the question can no longer be answered. */
  expiresAt: string;
}

/** True for a tool ref of the `ask_user` tool. */
export function isAskUserTool(toolRef: string): boolean {
  return toolRef.startsWith(ASK_USER_TOOL_PREFIX);
}

/** Whether a tool use names the `ask_user` tool among the tools offered to this step. */
function isAskUse(ctx: ToolContext, use: ToolUseBlock): boolean {
  const tool = ctx.tools.find((t) => t.modelName === use.name);
  return tool !== undefined && isAskUserTool(tool.toolRef);
}

/**
 * The error results of a round that asks while it also calls other tools. The step suspends on
 * the question with nothing else outstanding, so an ask shares its round with no other call: each
 * ask use of such a round is answered with {@link ASK_ALONE_TEXT} and never proposed.
 * @param ctx - step context.
 * @param uses - the round's tool_use blocks.
 * @returns the ids of the ask uses to refuse; empty when the round has none or only the ask.
 */
export function crowdedAskIds(ctx: ToolContext, uses: readonly ToolUseBlock[]): Set<string> {
  if (uses.length <= 1) return new Set();
  return new Set(uses.filter((u) => isAskUse(ctx, u)).map((u) => u.id));
}

/** A tool error result (kept here: worker-outcome imports this module). */
function errorResult(toolUseId: string, content: string): ToolResultBlock {
  return { type: 'tool_result', toolUseId, content, isError: true };
}

/** The tool error result of a refused ask. */
export function askAloneResult(toolUseId: string): ToolResultBlock {
  return errorResult(toolUseId, ASK_ALONE_TEXT);
}

/** An ALLOWed ask: the call, and the Guard request id that becomes the question id. */
interface AllowedAsk {
  call: { toolUseId: string; input: unknown };
  requestId: string;
}

/**
 * Run an ALLOWed `ask_user` call: write the question under the step's trusted scope.
 * @param ctx - step context (pool, user, agent, task and thread come from trusted step state).
 * @param a - the call and its request id.
 * @returns the question to wait on, or a tool error (the step goes on: nothing was asked).
 */
export async function runAskUserCall(ctx: ToolContext, a: AllowedAsk): Promise<Settled> {
  const { toolUseId } = a.call;
  // Second layer behind the Guard's unattended block: nobody is there to answer a routine run.
  if (ctx.unattended === true)
    return { result: errorResult(toolUseId, QUESTION_NOT_AVAILABLE_TEXT) };
  if (ctx.threadId === undefined)
    return { result: errorResult(toolUseId, QUESTION_NOT_AVAILABLE_TEXT) };
  // A Slack, Teams, email or SMS turn shows no question card: a question filed there is never seen
  // and the task would wait until it expires (#958 L1). The prompt already says so; this enforces it.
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
  // A replay that cannot read the first ask's expiry back is not expected; there is nothing to wait until.
  if (out.result.expires_at === undefined) {
    return { result: errorResult(toolUseId, QUESTION_FAILED_TEXT) };
  }
  return {
    question: { toolUseId, questionId: out.result.question_id, expiresAt: out.result.expires_at },
  };
}

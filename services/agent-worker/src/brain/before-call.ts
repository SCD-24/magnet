import { create } from '@bufbuild/protobuf';
import { BeforeCallRequestSchema, StrongKeysRequestSchema } from '@magnet/guard-proto';
import { callShapeOf } from '@magnet/runtime-contracts';
import type { AgentTool, CallShape, ModelMessage } from '@magnet/runtime-contracts';
import { isSkillsTool } from '../skills/executor.js';
import type { Call, ToolContext, ToolResultBlock } from '../activities/tools.js';
import { answerWithin } from './lookup.js';

/** Deadline of one StrongKeys or BeforeCall lookup, in milliseconds. */
export const BEFORE_CALL_DEADLINE_MS = 300;
/** Separators of the memory-engine shape key (memory-engine brain/keys.ts keyAt). */
const KEY_SEP = '\u001f';
const NAME_SEP = ',';

/** Before-call state of one step attempt. */
export interface BeforeCallScope {
  /** Strong lesson keys of the task; absent until loaded, empty when the load failed. */
  strongKeys?: ReadonlySet<string>;
  /** Task and call keys a before-call lesson already answered in this attempt. */
  intercepted?: Set<string>;
}

/**
 * Shape key of a call shape, as the memory-engine keys lessons (brain/keys.ts keyAt 'shape').
 * @param shape - the call shape.
 * @returns the key string.
 */
export function shapeKeyOf(shape: CallShape): string {
  const names = [...shape.names].sort().join(NAME_SEP);
  return [shape.tool, shape.program ?? '', shape.subcommand ?? '', names].join(KEY_SEP);
}

function warnFailed(ctx: ToolContext, err: unknown, msg: string): void {
  const { taskId, agentId } = ctx;
  const error = err instanceof Error ? err.name : 'unknown';
  ctx.logger?.warn({ taskId, agentId, error }, msg);
}

/**
 * Load the task's strong lesson keys onto the context, once per context (one activity attempt).
 * Fail-open: a missing client, a timeout or any error leaves no keys (logged as
 * brain.strong_keys_failed).
 * @param ctx - step context; supplies the client, ids and logger.
 */
export async function loadStrongKeys(ctx: ToolContext): Promise<void> {
  const client = ctx.brainClient;
  if (ctx.strongKeys !== undefined) return;
  ctx.strongKeys = new Set();
  if (client === undefined) return;
  const request = create(StrongKeysRequestSchema, {
    ...{ userId: ctx.userId, agentId: ctx.agentId, taskId: ctx.taskId },
  });
  try {
    const res = await answerWithin(BEFORE_CALL_DEADLINE_MS, (signal) =>
      client.strongKeys(request, { signal }),
    );
    ctx.strongKeys = new Set(res.keys);
  } catch (err) {
    warnFailed(ctx, err, 'brain.strong_keys_failed');
  }
}

function okResultIds(history: readonly ModelMessage[], results: readonly ToolResultBlock[]) {
  const blocks = [...history.flatMap((m) => m.blocks), ...results];
  return new Set(
    blocks.flatMap((b) => (b.type === 'tool_result' && !b.isError ? [b.toolUseId] : [])),
  );
}

/**
 * True when the step history holds a skills tool call with an ok result.
 * @param ctx - step context; maps model names to tool refs.
 * @param history - the step's conversation so far.
 * @param results - results of the current batch, not yet in the history.
 * @returns whether a skill was loaded.
 */
export function skillLoadedIn(
  ctx: ToolContext,
  history: readonly ModelMessage[],
  results: readonly ToolResultBlock[],
): boolean {
  const ok = okResultIds(history, results);
  const skills = new Set(ctx.tools.filter((t) => isSkillsTool(t.toolRef)).map((t) => t.modelName));
  return history.some((m) =>
    m.blocks.some((b) => b.type === 'tool_use' && skills.has(b.name) && ok.has(b.id)),
  );
}

async function fetchLesson(ctx: ToolContext, tool: AgentTool, call: Call): Promise<string> {
  const client = ctx.brainClient;
  if (client === undefined) return '';
  const request = create(BeforeCallRequestSchema, {
    ...{ userId: ctx.userId, agentId: ctx.agentId, taskId: ctx.taskId },
    ...{ threadId: ctx.threadId ?? '', toolRef: tool.toolRef },
    callShape: callShapeOf(tool.toolRef, tool.action, call.input),
  });
  const res = await answerWithin(BEFORE_CALL_DEADLINE_MS, (signal) =>
    client.beforeCall(request, { signal }),
  );
  ctx.servedIds = [...(ctx.servedIds ?? []), ...res.servedIds];
  return res.blockText;
}

const taskCallKey = (ctx: ToolContext, key: string) => `${ctx.taskId}${KEY_SEP}${key}`;

function strongKeyOf(ctx: ToolContext, tool: AgentTool, call: Call): string | undefined {
  const key = shapeKeyOf(callShapeOf(tool.toolRef, tool.action, call.input));
  const seen = ctx.intercepted?.has(taskCallKey(ctx, key)) === true;
  return ctx.strongKeys?.has(key) === true && !seen ? key : undefined;
}

/**
 * The Brain's lesson in place of the first call of a strong key in the task, as an ok tool result.
 * Knowledge only: nothing is proposed or run. Undefined (the call runs normally) when the key is
 * not strong, was answered already, a skill was loaded, or on a missing client, timeout or error
 * (logged as brain.before_call_failed).
 * @param ctx - step context; supplies the client, keys, ids and logger.
 * @param call - the call as the model made it.
 * @param history - the step's conversation so far.
 * @param results - results of the current batch, not yet in the history.
 * @returns the lesson result, or undefined.
 */
export async function beforeCallResult(
  ctx: ToolContext,
  call: Call,
  history: readonly ModelMessage[],
  results: readonly ToolResultBlock[],
): Promise<ToolResultBlock | undefined> {
  const tool = ctx.tools.find((t) => t.modelName === call.modelName);
  const key = tool === undefined ? undefined : strongKeyOf(ctx, tool, call);
  if (tool === undefined || key === undefined || skillLoadedIn(ctx, history, results)) {
    return undefined;
  }
  try {
    const text = await fetchLesson(ctx, tool, call);
    if (text === '') return undefined;
    ctx.intercepted = (ctx.intercepted ?? new Set()).add(taskCallKey(ctx, key));
    return { type: 'tool_result', toolUseId: call.toolUseId, content: text, isError: false };
  } catch (err) {
    warnFailed(ctx, err, 'brain.before_call_failed');
    return undefined;
  }
}

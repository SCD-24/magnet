import { create } from '@bufbuild/protobuf';
import { BeforeCallRequestSchema, StrongKeysRequestSchema } from '@magnet/guard-proto';
import { callShapeOf } from '@magnet/runtime-contracts';
import type { AgentTool, CallShape, ModelMessage } from '@magnet/runtime-contracts';
import { isSkillsTool } from '../skills/executor.js';
import type { Call, ToolContext, ToolResultBlock } from '../activities/tools.js';
import { answerWithin } from './lookup.js';

export const BEFORE_CALL_DEADLINE_MS = 300;
const KEY_SEP = '\u001f';
const NAME_SEP = ',';

export interface BeforeCallScope {
  strongKeys?: ReadonlySet<string>;
  intercepted?: Set<string>;
}

export function shapeKeyOf(shape: CallShape): string {
  const names = [...shape.names].sort().join(NAME_SEP);
  return [shape.tool, shape.program ?? '', shape.subcommand ?? '', names].join(KEY_SEP);
}

function warnFailed(ctx: ToolContext, err: unknown, msg: string): void {
  const { taskId, agentId } = ctx;
  const error = err instanceof Error ? err.name : 'unknown';
  ctx.logger?.warn({ taskId, agentId, error }, msg);
}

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

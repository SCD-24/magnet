import { withUserContext } from '@magnet/db';
import {
  callShapeOf,
  EVENT_TYPES,
  NOT_RUN_CLASS_PREFIX,
  toolOutcomePayloadSchema,
  toolStartedPayloadSchema,
} from '@magnet/runtime-contracts';
import type {
  AgentTool,
  PendingToolUse,
  ToolOutcomePayload,
  ToolTarget,
} from '@magnet/runtime-contracts';
import { ulid } from 'ulid';
import { onCancelled, stopIfAbandoned, stopIfCancelled } from './cancellation.js';
import { EVENT_SOURCE, EVENT_TRUST } from './step-events.js';
import { toolTargetOf } from './tool-target.js';
import type { Call, ToolContext, ToolResultBlock } from './tools.js';

const MAX_ERROR_CLASS_LENGTH = 64;
const OK_CLASS = 'ok';
const UNKNOWN_CLASS_WORD = 'unknown';
const JSONB_UNSAFE = /\0|\p{Cs}/gu;

const INSERT_TOOL_OUTCOME = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

export function errorClassOf(settled: ToolResultBlock): string {
  if (!settled.isError) return OK_CLASS;
  const first = settled.content.trim().split(/\s+/)[0] ?? '';
  const word = first.toLowerCase().replace(/[^a-z0-9_]/g, '') || UNKNOWN_CLASS_WORD;
  return `error:${word}`.slice(0, MAX_ERROR_CLASS_LENGTH);
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}

function outcomePayload(
  ctx: ToolContext,
  tool: Pick<AgentTool, 'toolRef' | 'action'>,
  call: Call,
  settled: ToolResultBlock,
  durationMs: number,
  requestId: string,
): ToolOutcomePayload {
  return toolOutcomePayloadSchema.parse({
    ...{ taskId: ctx.taskId, agentId: ctx.agentId, toolRef: tool.toolRef, action: tool.action },
    requestId,
    callShape: callShapeOf(tool.toolRef, tool.action, call.input),
    ...{ status: settled.isError ? 'error' : 'ok', errorClass: errorClassOf(settled) },
    taint: [...(ctx.taint ?? [])],
    durationMs,
    resultBytes: new TextEncoder().encode(settled.content).byteLength,
    selfReported: true,
  });
}

export async function recordToolOutcome(
  ctx: ToolContext,
  tool: Pick<AgentTool, 'toolRef' | 'action'>,
  call: Call,
  settled: ToolResultBlock,
  durationMs: number,
  requestId: string,
): Promise<void> {
  await appendToolEvent(ctx, tool.toolRef, EVENT_TYPES.toolOutcome, () =>
    outcomePayload(ctx, tool, call, settled, durationMs, requestId),
  );
}

export interface ToolEnding {
  status: 'error' | 'denied' | 'expired' | 'cancelled';
  reason: string;
}

export async function recordToolEnded(
  ctx: ToolContext,
  a: { tool: Pick<AgentTool, 'toolRef' | 'action'>; call: Call; requestId: string },
  ending: ToolEnding,
): Promise<void> {
  const { tool, call, requestId } = a;
  await appendToolEvent(ctx, tool.toolRef, EVENT_TYPES.toolOutcome, () =>
    toolOutcomePayloadSchema.parse({
      ...{ taskId: ctx.taskId, agentId: ctx.agentId, toolRef: tool.toolRef, action: tool.action },
      requestId,
      callShape: callShapeOf(tool.toolRef, tool.action, call.input),
      ...{ status: ending.status, errorClass: `${NOT_RUN_CLASS_PREFIX}${ending.reason}` },
      ...{ taint: [...(ctx.taint ?? [])], selfReported: true },
    }),
  );
}

const CANCELLED: ToolEnding = { status: 'cancelled', reason: 'cancelled' };

type EndedCall = Parameters<typeof recordToolEnded>[1];

export async function startOrStop(
  ctx: ToolContext,
  a: EndedCall,
  alreadyStarted: boolean,
): Promise<void> {
  stopIfAbandoned(ctx.cancel);
  if (!alreadyStarted) await recordToolStarted(ctx, a.tool, a.requestId, a.call.input);
  if (ctx.cancel?.requested() !== true) return;
  await recordToolEnded(ctx, a, CANCELLED);
  stopIfCancelled(ctx.cancel);
}

export async function stopPendingIfCancelled(
  ctx: ToolContext,
  left: PendingToolUse[],
): Promise<void> {
  if (ctx.cancel?.requested() !== true) return;
  for (const p of left) {
    const tool = ctx.tools.find((t) => t.modelName === p.modelName);
    if (p.awaitControl === true || tool === undefined) continue;
    await recordToolEnded(ctx, { tool, call: p, requestId: p.requestId }, CANCELLED);
  }
  stopIfCancelled(ctx.cancel);
}

export async function resumeAtSafePoint<T>(
  ctx: ToolContext,
  left: PendingToolUse[],
  resume: () => Promise<T>,
): Promise<T> {
  await stopPendingIfCancelled(ctx, left);
  return onCancelled(resume, () => stopPendingIfCancelled(ctx, left.slice(1)));
}

async function appendToolEvent(
  ctx: ToolContext,
  toolRef: string,
  type: string,
  payload: () => object,
): Promise<void> {
  const { taskId, agentId, userId } = ctx;
  try {
    const params = [ulid(), agentId, taskId, type, JSON.stringify(payload())];
    await withUserContext(ctx.pool, userId, (c) =>
      c.query(INSERT_TOOL_OUTCOME, [...params, userId, EVENT_SOURCE, EVENT_TRUST]),
    );
  } catch (err) {
    const failed = type === EVENT_TYPES.toolStarted ? 'tool_started' : 'tool_outcome';
    ctx.logger?.warn(
      { taskId, agentId, toolRef, error: errorName(err) },
      `${failed}.record_failed`,
    );
  }
}

function storableTarget(toolRef: string, input: unknown): ToolTarget | undefined {
  const target = toolTargetOf(toolRef, input);
  return target && { ...target, value: target.value.replace(JSONB_UNSAFE, '\uFFFD') };
}

export async function recordToolStarted(
  ctx: ToolContext,
  tool: Pick<AgentTool, 'toolRef' | 'action'>,
  requestId: string,
  input: unknown,
): Promise<void> {
  const { taskId, agentId } = ctx;
  await appendToolEvent(ctx, tool.toolRef, EVENT_TYPES.toolStarted, () => {
    const target = storableTarget(tool.toolRef, input);
    return toolStartedPayloadSchema.parse({
      ...{ taskId, agentId, toolRef: tool.toolRef, action: tool.action, requestId },
      ...(target && { target }),
    });
  });
}

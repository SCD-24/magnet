import { withUserContext } from '@magnet/db';
import {
  callShapeOf,
  EVENT_TYPES,
  NOT_RUN_CLASS_PREFIX,
  toolOutcomePayloadSchema,
  toolStartedPayloadSchema,
} from '@magnet/runtime-contracts';
import type { AgentTool, ToolOutcomePayload } from '@magnet/runtime-contracts';
import { ulid } from 'ulid';
import { EVENT_SOURCE, EVENT_TRUST } from './step-events.js';
import type { Call, ToolContext, ToolResultBlock } from './tools.js';

/** Longest errorClass the tool.outcome payload accepts. */
const MAX_ERROR_CLASS_LENGTH = 64;
/** Error class of a successful call. */
const OK_CLASS = 'ok';
/** Error class text when the failed result has no word to name it by. */
const UNKNOWN_CLASS_WORD = 'unknown';

const INSERT_TOOL_OUTCOME = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

/**
 * Error class of a settled call: 'ok', or 'error:<first word>' with the word lowercased and kept to
 * letters, digits and underscores, so no value beyond the first word reaches the event.
 */
export function errorClassOf(settled: ToolResultBlock): string {
  if (!settled.isError) return OK_CLASS;
  const first = settled.content.trim().split(/\s+/)[0] ?? '';
  const word = first.toLowerCase().replace(/[^a-z0-9_]/g, '') || UNKNOWN_CLASS_WORD;
  return `error:${word}`.slice(0, MAX_ERROR_CLASS_LENGTH);
}

/** Name of a thrown error, without its message (a message can carry argument values). */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}

/** The tool.outcome payload of one settled call; parsed against the contract, so it throws on a bad value. */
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

/**
 * Append one tool.outcome event for a settled tool call. Records the call's shape and result
 * status only, never argument or result values. Never throws and never changes the tool result: a
 * failed insert is logged as tool_outcome.record_failed and dropped.
 * @param ctx - step context; supplies the pool, scope, taint labels and logger.
 * @param tool - the tool the model called.
 * @param call - the call as the model made it; only its input key names are recorded.
 * @param settled - the tool result the call settled to.
 * @param durationMs - wall-clock time the call took, in milliseconds.
 * @param requestId - the Guard request id of the call's proposal, recorded as the event's requestId.
 */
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

/** How a call that never ran ended: its tool.outcome status and why it did not run. */
export interface ToolEnding {
  status: 'error' | 'denied' | 'expired';
  /** Fixed reason word, recorded as errorClass `not_run:<reason>`; never a value. */
  reason: string;
}

/**
 * Append the terminal tool.outcome of a call that was started but never ran (the Guard was
 * unreachable, the approval was denied or expired, the runtime refused it). Same payload shape as
 * {@link recordToolOutcome}, without duration or size. Never throws: a failed insert is logged as
 * tool_outcome.record_failed and dropped.
 * @param ctx - step context; supplies the pool, scope, taint labels and logger.
 * @param a - the call, its tool and the request id its tool.started carries.
 * @param ending - the status and reason the call ended with.
 */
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

/** Append one tool event as the worker; a failed build or insert is logged and dropped. */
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

/**
 * Append one tool.started event for a call about to be proposed and run. Carries the request id
 * its tool.outcome will carry, and no input values. Never throws: a failed insert is logged as
 * tool_started.record_failed and dropped, so the call runs regardless.
 * @param ctx - step context; supplies the pool, scope and logger.
 * @param tool - the tool the model called.
 * @param requestId - the Guard request id the call is proposed under.
 */
export async function recordToolStarted(
  ctx: ToolContext,
  tool: Pick<AgentTool, 'toolRef' | 'action'>,
  requestId: string,
): Promise<void> {
  const { taskId, agentId } = ctx;
  await appendToolEvent(ctx, tool.toolRef, EVENT_TYPES.toolStarted, () =>
    toolStartedPayloadSchema.parse({
      ...{ taskId, agentId, toolRef: tool.toolRef, action: tool.action, requestId },
    }),
  );
}

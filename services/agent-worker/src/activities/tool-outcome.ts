import { withUserContext } from '@magnet/db';
import { callShapeOf, EVENT_TYPES, toolOutcomePayloadSchema } from '@magnet/runtime-contracts';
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
  const { taskId, agentId, userId } = ctx;
  try {
    const payload = outcomePayload(ctx, tool, call, settled, durationMs, requestId);
    const params = [ulid(), agentId, taskId, EVENT_TYPES.toolOutcome, JSON.stringify(payload)];
    await withUserContext(ctx.pool, userId, (c) =>
      c.query(INSERT_TOOL_OUTCOME, [...params, userId, EVENT_SOURCE, EVENT_TRUST]),
    );
  } catch (err) {
    ctx.logger?.warn(
      { taskId, agentId, toolRef: tool.toolRef, error: errorName(err) },
      'tool_outcome.record_failed',
    );
  }
}

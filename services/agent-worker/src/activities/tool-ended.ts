import { Outcome, type ActionOutcome } from '@magnet/guard-proto';
import { CONTROL_HELD_CLASS, NOT_RUN_CLASS_PREFIX } from '@magnet/runtime-contracts';
import type { AgentTool } from '@magnet/runtime-contracts';
import { recordToolEnded, type ToolEnding } from './tool-outcome.js';
import { errorResult, settle, type Settled } from './worker-outcome.js';
import type { Call, ToolContext } from './tools.js';

/** A started call: the call, its tool, and the request id its tool.started carries. */
export interface StartedCall {
  call: Call;
  tool: AgentTool;
  requestId: string;
}

/** Reason of the control_held ending; recordToolEnded prefixes it, giving CONTROL_HELD_CLASS. */
const CONTROL_HELD_ENDING = CONTROL_HELD_CLASS.slice(NOT_RUN_CLASS_PREFIX.length);

/** Endings of the worker paths on which a started call never runs and nothing else records it. */
export const ENDINGS = {
  guardUnavailable: { status: 'error', reason: 'guard_unavailable' },
  notConfigured: { status: 'error', reason: 'not_configured' },
  refused: { status: 'error', reason: 'refused' },
  controlHeld: { status: 'error', reason: CONTROL_HELD_ENDING },
} as const satisfies Record<string, ToolEnding>;

/**
 * Append the terminal tool.outcome of a call that never ran, then answer the model with `text`.
 * @param ctx - step context.
 * @param a - the started call.
 * @param ending - the status and reason it ended with.
 * @param text - the tool error the model sees.
 * @returns the settled tool error.
 */
export async function endedResult(
  ctx: ToolContext,
  a: StartedCall,
  ending: ToolEnding,
  text: string,
): Promise<Settled> {
  await recordToolEnded(ctx, a, ending);
  return { result: errorResult(a.call.toolUseId, text) };
}

/**
 * Ending of a non-ALLOW Guard answer the Guard writes no tool.outcome for: a denied or expired
 * approval, an approval still unanswered when the step resumed, or an ASK without an approval.
 * A BLOCK has none here: the Guard appends its 'blocked' tool.outcome itself.
 */
function endingOf(out: ActionOutcome, resumed: boolean): ToolEnding | undefined {
  if (out.outcome === Outcome.DENY) return { status: 'denied', reason: 'approval_denied' };
  if (out.outcome === Outcome.EXPIRED) return { status: 'expired', reason: 'approval_expired' };
  if (out.outcome !== Outcome.ASK) return undefined;
  if (resumed) return { status: 'expired', reason: 'approval_timeout' };
  return out.approvalId === '' ? { status: 'error', reason: 'approval_unavailable' } : undefined;
}

/**
 * Settle a non-ALLOW Guard answer; one that ends the call appends its terminal tool.outcome.
 * @param ctx - step context.
 * @param a - the started call.
 * @param out - the Guard's answer.
 * @param resumed - true when the step resumed after an approval or control wait.
 * @returns the settled result or pending approval.
 */
export async function settleDecided(
  ctx: ToolContext,
  a: StartedCall,
  out: ActionOutcome,
  resumed: boolean,
): Promise<Settled> {
  const s = settle(a.call, a.requestId, out, resumed);
  const ending = endingOf(out, resumed);
  if (ending !== undefined && 'result' in s) await recordToolEnded(ctx, a, ending);
  return s;
}

import { Outcome, type ActionOutcome } from '@magnet/guard-proto';
import { CONTROL_HELD_CLASS, NOT_RUN_CLASS_PREFIX } from '@magnet/runtime-contracts';
import type { AgentTool } from '@magnet/runtime-contracts';
import { recordToolEnded, type ToolEnding } from './tool-outcome.js';
import { errorResult, settle, type Settled } from './worker-outcome.js';
import type { Call, ToolContext } from './tools.js';

export interface StartedCall {
  call: Call;
  tool: AgentTool;
  requestId: string;
}

const CONTROL_HELD_ENDING = CONTROL_HELD_CLASS.slice(NOT_RUN_CLASS_PREFIX.length);

export const ENDINGS = {
  guardUnavailable: { status: 'error', reason: 'guard_unavailable' },
  notConfigured: { status: 'error', reason: 'not_configured' },
  refused: { status: 'error', reason: 'refused' },
  controlHeld: { status: 'error', reason: CONTROL_HELD_ENDING },
} as const satisfies Record<string, ToolEnding>;

export async function endedResult(
  ctx: ToolContext,
  a: StartedCall,
  ending: ToolEnding,
  text: string,
): Promise<Settled> {
  await recordToolEnded(ctx, a, ending);
  return { result: errorResult(a.call.toolUseId, text) };
}

function endingOf(out: ActionOutcome, resumed: boolean): ToolEnding | undefined {
  if (out.outcome === Outcome.DENY) return { status: 'denied', reason: 'approval_denied' };
  if (out.outcome === Outcome.EXPIRED) return { status: 'expired', reason: 'approval_expired' };
  if (out.outcome !== Outcome.ASK) return undefined;
  if (resumed) return { status: 'expired', reason: 'approval_timeout' };
  return out.approvalId === '' ? { status: 'error', reason: 'approval_unavailable' } : undefined;
}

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

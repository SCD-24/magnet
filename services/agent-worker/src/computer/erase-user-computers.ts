import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { Computer } from '@magnet/guard-proto';
import { buildTransport } from './client.js';
import type { ComputerClientOptions } from './client.js';

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export const ERASE_COMPUTERS_TIMEOUT_MS = 600_000;

export const ERASE_COMPUTERS_MAX_CALLS = 20;

export interface EraseComputersAnswer {
  destroyed: number;
  remaining: number;
}

export interface ComputerEraser {
  eraseUserComputers(userId: string): Promise<EraseComputersAnswer>;
}

export type ComputersNotDone =
  | 'invalid_user'
  | 'cold_tier_unavailable'
  | 'erasure_not_running'
  | 'remaining'
  | 'no_progress'
  | 'too_many_calls'
  | `error:${string}`;

export type ComputersStageResult =
  | { done: true; destroyed: number }
  | { done: false; reason: ComputersNotDone; destroyed: number; remaining?: number };

function failureReason(error: unknown): ComputersNotDone {
  const e = ConnectError.from(error);
  if (e.code === Code.Unavailable && e.rawMessage === 'cold_tier_unavailable') {
    return 'cold_tier_unavailable';
  }
  if (e.code === Code.FailedPrecondition && e.rawMessage === 'erasure_not_running') {
    return 'erasure_not_running';
  }
  return `error:${Code[e.code]?.toLowerCase() ?? 'unknown'}`;
}

function wellFormed(a: EraseComputersAnswer): boolean {
  return [a.destroyed, a.remaining].every((n) => Number.isInteger(n) && n >= 0);
}

export async function eraseUserComputersStage(
  computers: ComputerEraser,
  userId: string,
): Promise<ComputersStageResult> {
  if (!ULID.test(userId)) return { done: false, reason: 'invalid_user', destroyed: 0 };
  let destroyed = 0;
  for (let call = 0; call < ERASE_COMPUTERS_MAX_CALLS; call += 1) {
    let answer: EraseComputersAnswer;
    try {
      answer = await computers.eraseUserComputers(userId);
    } catch (error) {
      return { done: false, reason: failureReason(error), destroyed };
    }
    if (!wellFormed(answer)) return { done: false, reason: 'error:malformed_answer', destroyed };
    destroyed += answer.destroyed;
    if (answer.remaining === 0) return { done: true, destroyed };
    if (answer.destroyed === 0) {
      return { done: false, reason: 'no_progress', destroyed, remaining: answer.remaining };
    }
  }
  return { done: false, reason: 'too_many_calls', destroyed };
}

export interface AgentsStageDeps {
  computers: ComputerEraser;
  purgeAgents(userId: string): Promise<void>;
}

export type AgentsStageResult =
  | { done: true; destroyed: number }
  | { done: false; reason: ComputersNotDone | 'purge_failed'; destroyed: number };

export async function runAgentsStage(
  deps: AgentsStageDeps,
  userId: string,
): Promise<AgentsStageResult> {
  const vms = await eraseUserComputersStage(deps.computers, userId);
  if (!vms.done) return { done: false, reason: vms.reason, destroyed: vms.destroyed };
  try {
    await deps.purgeAgents(userId);
  } catch {
    return { done: false, reason: 'purge_failed', destroyed: vms.destroyed };
  }
  return { done: true, destroyed: vms.destroyed };
}

export function createComputerEraser(options: ComputerClientOptions): ComputerEraser {
  const rpc = createClient(Computer, buildTransport(options));
  return {
    eraseUserComputers: async (userId) => {
      const res = await rpc.eraseUserComputers(
        { userId },
        { timeoutMs: ERASE_COMPUTERS_TIMEOUT_MS },
      );
      return { destroyed: res.destroyed, remaining: res.remaining };
    },
  };
}

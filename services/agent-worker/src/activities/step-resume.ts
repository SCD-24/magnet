/**
 * What a resumed step holds before its first round. A resume proposes its approved calls again;
 * one that settles into a spawn (a worker-executed call the runtime finishes by running a
 * sub-agent) has no tool result yet, so the step suspends as 'delegations' before any model call.
 */
import type { ModelMessage, PendingToolUse, SpawnCall } from '@magnet/runtime-contracts';
import type { Suspended } from './step-suspend.js';

/** Spawns the approved calls of a resume settled into; the step suspends on them before any round. */
export interface ResumeSpawns {
  spawns: SpawnCall[];
}

/**
 * The empty collection a resume fills while it proposes its approved calls again.
 * @returns no spawn.
 */
export function resumeSpawns(): ResumeSpawns {
  return { spawns: [] };
}

/**
 * The 'delegations' suspension of a resume whose approved calls settled into spawns. Calls that
 * parked for control in the same resume stay pending in its state.
 * @param s - the conversation after the resume's results, the spawns and the parked calls.
 * @returns the suspension, or undefined when no call settled into a spawn.
 */
export function spawnSuspension(
  s: ResumeSpawns & { messages: ModelMessage[]; parked: PendingToolUse[] },
): Suspended | undefined {
  if (s.spawns.length === 0) return undefined;
  const state = { messages: s.messages, pending: s.parked };
  const none = { calls: [], messageCalls: [], approvalIds: [] };
  return { kind: 'delegations', ...none, spawnCalls: s.spawns, state };
}

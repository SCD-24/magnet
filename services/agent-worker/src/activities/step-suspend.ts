import type { ModelMessage, StepResult } from '@magnet/runtime-contracts';
import type { ToolBatch } from './tools.js';

/** The suspensions a tool round can end in. */
export type Suspended = Extract<
  StepResult,
  { kind: 'awaiting_approval' | 'awaiting_control' | 'agent_messages' | 'delegations' }
>;

/**
 * The suspension a finished tool round ends in, if any. Delegate calls win (message calls of the
 * same round ride along), then message calls, then pending approvals or a control wait.
 * @param done - the round's tool batch.
 * @param messages - the conversation including the round's results.
 * @returns the suspension, or undefined when the round has nothing outstanding.
 */
export function suspensionOf(done: ToolBatch, messages: ModelMessage[]): Suspended | undefined {
  const state = { messages, pending: done.pending };
  const { approvalIds } = done;
  if (done.delegateCalls.length > 0 || done.spawnCalls.length > 0) {
    const calls = done.delegateCalls;
    const spawn = done.spawnCalls.length > 0 ? { spawnCalls: done.spawnCalls } : {};
    const messageCalls = done.messageCalls;
    return { kind: 'delegations', calls, ...spawn, messageCalls, approvalIds, state };
  }
  if (done.messageCalls.length > 0) {
    return { kind: 'agent_messages', calls: done.messageCalls, approvalIds, state };
  }
  if (done.pending.length === 0) return undefined;
  if (approvalIds.length === 0) return { kind: 'awaiting_control', state };
  return { kind: 'awaiting_approval', approvalIds, state };
}

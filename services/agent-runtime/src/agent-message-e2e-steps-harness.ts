/*
 * Scripts for the stub `runAgentStep` activity of the agent-message E2E (re-exported from
 * agent-message-e2e-harness.ts). Never imported by production code (excluded from the build).
 */
import type { AgentMessageCall, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import { ulid } from 'ulid';

/** Scripted behaviour of the (stub) `runAgentStep` activity. */
export type StepScript = (input: RunAgentStepInput) => Promise<StepResult>;

const EMPTY_STATE = { messages: [], pending: [] };

/** A `send_agent_message` call the worker would hand to the workflow. */
export function messageCall(
  recipient: string,
  text: string,
  requestId: string = ulid(),
  extra: { priority?: 'normal' | 'high'; in_reply_to?: string } = {},
): AgentMessageCall {
  return { toolUseId: `tu-${requestId}`, requestId, input: { recipient, text, ...extra } };
}

/** Step that replies at once. */
export const repliesWith =
  (replyEventId = 'REPLY'): StepScript =>
  () =>
    Promise.resolve({ kind: 'replied', replyEventId });

/**
 * Step that asks the workflow to send `calls` on its first run, then replies when resumed with
 * the tool results.
 */
export const sendsThenReplies =
  (calls: AgentMessageCall[], approvalIds: string[] = []): StepScript =>
  (input) =>
    Promise.resolve(
      input.resume === undefined
        ? { kind: 'agent_messages', calls, approvalIds, state: EMPTY_STATE }
        : { kind: 'replied', replyEventId: 'REPLY' },
    );

/** Route steps by `input.agentId`; agents without a script just reply. */
export const scriptByAgent =
  (scripts: Record<string, StepScript>): StepScript =>
  (input) =>
    (scripts[input.agentId] ?? repliesWith())(input);

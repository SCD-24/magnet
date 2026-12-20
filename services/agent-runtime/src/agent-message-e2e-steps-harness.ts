import type { AgentMessageCall, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import { ulid } from 'ulid';

export type StepScript = (input: RunAgentStepInput) => Promise<StepResult>;

const EMPTY_STATE = { messages: [], pending: [] };

export function messageCall(
  recipient: string,
  text: string,
  requestId: string = ulid(),
  extra: { priority?: 'normal' | 'high'; in_reply_to?: string } = {},
): AgentMessageCall {
  return { toolUseId: `tu-${requestId}`, requestId, input: { recipient, text, ...extra } };
}

export const repliesWith =
  (replyEventId = 'REPLY'): StepScript =>
  () =>
    Promise.resolve({ kind: 'replied', replyEventId });

export const sendsThenReplies =
  (calls: AgentMessageCall[], approvalIds: string[] = []): StepScript =>
  (input) =>
    Promise.resolve(
      input.resume === undefined
        ? { kind: 'agent_messages', calls, approvalIds, state: EMPTY_STATE }
        : { kind: 'replied', replyEventId: 'REPLY' },
    );

export const scriptByAgent =
  (scripts: Record<string, StepScript>): StepScript =>
  (input) =>
    (scripts[input.agentId] ?? repliesWith())(input);

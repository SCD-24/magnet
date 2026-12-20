import { createHash } from 'node:crypto';
import { ActionKind, Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { AGENT_MESSAGE_TOOL_REF, DELEGATE_TOOL_REF } from '@magnet/runtime-contracts';
import type {
  PrepareDelegationInput,
  SendAgentMessageInput,
  SendAgentMessageResult,
} from '@magnet/runtime-contracts';

export interface MessageProposal {
  requestId: string;
  taskId: string;
  agentId: string;
  definitionVersion: string;
  kind: ActionKind;
  toolRef: string;
  arguments: Uint8Array;
  destination: string;
  credentialHandle: string;
  taint: string[];
  justification: string;
}

export interface GuardedMessage {
  text: string;
  in_reply_to?: string | null | undefined;
}

export interface GuardClient {
  proposeAction(req: MessageProposal): Promise<ActionOutcome>;
}

export const rejected = (error: string): SendAgentMessageResult => ({ status: 'rejected', error });

export function guardArguments(
  recipientId: string,
  input: GuardedMessage,
  priority: string,
): Uint8Array {
  const textSha256 = createHash('sha256').update(input.text, 'utf8').digest('hex');
  const args = {
    in_reply_to: input.in_reply_to ?? null,
    priority,
    recipient_agent_id: recipientId,
    text_sha256: textSha256,
  };
  return new TextEncoder().encode(JSON.stringify(args));
}

export async function propose(
  guard: GuardClient,
  input: SendAgentMessageInput,
  recipientId: string,
  args: Uint8Array,
): Promise<ActionOutcome> {
  return guard.proposeAction({
    requestId: input.requestId,
    taskId: input.taskId,
    agentId: input.senderAgentId,
    definitionVersion: input.definitionVersion,
    kind: ActionKind.MESSAGE,
    toolRef: AGENT_MESSAGE_TOOL_REF,
    arguments: args,
    destination: `agent:${recipientId}`,
    credentialHandle: '',
    taint: input.taint ?? [],
    justification: '',
  });
}

export function refusal(out: ActionOutcome): SendAgentMessageResult | undefined {
  if (out.outcome === Outcome.ALLOW) return undefined;
  if (out.outcome === Outcome.ASK) {
    return out.approvalId === ''
      ? rejected('approval unavailable')
      : { status: 'awaiting_approval', approvalId: out.approvalId };
  }
  const name = Outcome[out.outcome] ?? 'UNKNOWN';
  return rejected(`message not permitted (${name}): ${out.reason}`);
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export function delegateArguments(
  recipientId: string,
  task: string,
  acceptanceCriteria: string | undefined,
): Uint8Array {
  const args = {
    acceptance_criteria_sha256:
      acceptanceCriteria === undefined ? null : sha256(acceptanceCriteria),
    recipient_agent_id: recipientId,
    task_sha256: sha256(task),
  };
  return new TextEncoder().encode(JSON.stringify(args));
}

export async function proposeDelegate(
  guard: GuardClient,
  input: PrepareDelegationInput,
  recipientId: string,
  args: Uint8Array,
): Promise<ActionOutcome> {
  return guard.proposeAction({
    requestId: input.requestId,
    taskId: input.taskId,
    agentId: input.senderAgentId,
    definitionVersion: input.definitionVersion,
    kind: ActionKind.DELEGATE,
    toolRef: DELEGATE_TOOL_REF,
    arguments: args,
    destination: `agent:${recipientId}`,
    credentialHandle: '',
    taint: input.taint ?? [],
    justification: '',
  });
}

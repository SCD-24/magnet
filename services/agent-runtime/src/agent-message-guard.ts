import { createHash } from 'node:crypto';
import { ActionKind, Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { AGENT_MESSAGE_TOOL_REF, DELEGATE_TOOL_REF } from '@magnet/runtime-contracts';
import type {
  PrepareDelegationInput,
  SendAgentMessageInput,
  SendAgentMessageResult,
} from '@magnet/runtime-contracts';

/** A Guard proposal for a message to another agent (arguments are JCS bytes). */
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

/** The part of a send the Guard arguments are derived from. */
export interface GuardedMessage {
  text: string;
  in_reply_to?: string | null | undefined;
}

/** The Guard client surface the send activity uses. */
export interface GuardClient {
  proposeAction(req: MessageProposal): Promise<ActionOutcome>;
}

/** A rejected send result. */
export const rejected = (error: string): SendAgentMessageResult => ({ status: 'rejected', error });

/**
 * Guard arguments: JCS (RFC 8785) of the four keys, which are plain ASCII strings or null, so
 * writing them in code-point order is canonical. The text itself never leaves the runtime.
 * @param recipientId - the recipient agent id.
 * @param input - the message (only its text hash and reply id are used).
 * @param priority - the resolved priority.
 */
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

/**
 * Ask the Guard whether the sender may message one recipient.
 * @param guard - Policy Guard client.
 * @param input - the send (its requestId is the Guard request id).
 * @param recipientId - the recipient agent id.
 * @param args - JCS arguments from {@link guardArguments}.
 */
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

/**
 * The non-ALLOW outcomes as results; undefined on ALLOW.
 * @param out - the Guard's decision.
 */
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

/** Hex SHA-256 of a UTF-8 string. */
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * DELEGATE Guard arguments: JCS (RFC 8785) of the three keys, plain ASCII strings or null in
 * code-point order. Neither the task nor the acceptance criteria leave the runtime: only hashes.
 * @param recipientId - the delegate agent id.
 * @param task - the delegated task text.
 * @param acceptanceCriteria - the acceptance criteria, when given.
 */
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

/**
 * Ask the Guard whether the sender's task may delegate to one recipient (DELEGATE proposal to
 * `agent:<recipientId>` with the round's taint). The request id is stable across retries, so a
 * retry after an approval is answered from the recorded decision.
 * @param guard - Policy Guard client.
 * @param input - the delegation (its requestId is the Guard request id).
 * @param recipientId - the delegate agent id.
 * @param args - JCS arguments from {@link delegateArguments}.
 */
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

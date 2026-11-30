import { withUserContext } from '@magnet/db';
import { attachmentsSchema } from '@magnet/runtime-contracts';
import type { AttachmentRef } from '@magnet/runtime-contracts';
import { z } from 'zod';
import type { RoutingDeps } from './routing.js';

/** The user text of a message that has attachments and no text; a fixed string, never a filename. */
export const ATTACHMENT_ONLY_USER_TEXT = 'The user sent attachments.';

/** The task goal of a message with no text; goals feed the intent judge, so no filename or content. */
export const ATTACHMENT_ONLY_GOAL = 'Handle a message with attachments';

/** The task goal for a message's text: the text itself, or a fixed neutral goal when it has none. */
export function goalOfMessage(text: string): string {
  return text === '' ? ATTACHMENT_ONLY_GOAL : text;
}

/** The user text for a message's text: the text itself, or a fixed sentence when it has none. */
export function userTextOfMessage(text: string): string {
  return text === '' ? ATTACHMENT_ONLY_USER_TEXT : text;
}

/**
 * Workflow-input fragment for pinned references: the `attachments` key only when there are some,
 * so an input without attachments stays byte-identical (in-flight workflows replay). References
 * pass as given, `source` included: callers pass a task's own message, or {@link attachmentsOfChain}.
 * @param attachments - the message's references, if any.
 */
export function attachmentsInput(attachments: readonly AttachmentRef[] | undefined): {
  attachments?: AttachmentRef[];
} {
  return attachments === undefined || attachments.length === 0
    ? {}
    : { attachments: [...attachments] };
}

// Only the user's own message.received counts: an agent cannot plant references in the chain.
const SELECT_SOURCE_MESSAGE = `SELECT payload FROM event_log.event
  WHERE id = $1 AND type = 'message.received' AND trust = 'user'`;

const sourcePayloadSchema = z.object({ attachments: attachmentsSchema.optional() });

/** A reference without its `source`: a paste is trusted only on the task its own message started. */
function withoutSource(ref: AttachmentRef): AttachmentRef {
  const copy = { ...ref };
  delete copy.source;
  return copy;
}

/**
 * The pinned references of a conversation's source message: the message.received event at
 * `correlationId` (the id of the room message that started the chain), trust 'user'. Read from the
 * event, never from an agent's text. A database error throws, so the caller's drain retries.
 * Every reference loses its `source`: the woken task did not start from that message, so a paste
 * among them is not its user's own words and is viewed like any other attachment.
 * @param deps - routing dependencies.
 * @param userId - owner of the conversation.
 * @param correlationId - the chain's correlation id.
 * @returns the references; empty when the id is not a user message or it has none.
 */
export async function attachmentsOfChain(
  deps: Pick<RoutingDeps, 'pool'>,
  userId: string,
  correlationId: string,
): Promise<AttachmentRef[]> {
  const res = await withUserContext(deps.pool, userId, (c) =>
    c.query<{ payload: unknown }>(SELECT_SOURCE_MESSAGE, [correlationId]),
  );
  const parsed = sourcePayloadSchema.safeParse(res.rows[0]?.payload);
  return parsed.success ? (parsed.data.attachments ?? []).map(withoutSource) : [];
}

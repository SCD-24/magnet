import { withUserContext } from '@magnet/db';
import { attachmentsSchema } from '@magnet/runtime-contracts';
import type { AttachmentRef } from '@magnet/runtime-contracts';
import { z } from 'zod';
import type { RoutingDeps } from './routing.js';

export const ATTACHMENT_ONLY_USER_TEXT = 'The user sent attachments.';

export const ATTACHMENT_ONLY_GOAL = 'Handle a message with attachments';

export function goalOfMessage(text: string): string {
  return text === '' ? ATTACHMENT_ONLY_GOAL : text;
}

export function userTextOfMessage(text: string): string {
  return text === '' ? ATTACHMENT_ONLY_USER_TEXT : text;
}

export function attachmentsInput(attachments: readonly AttachmentRef[] | undefined): {
  attachments?: AttachmentRef[];
} {
  return attachments === undefined || attachments.length === 0
    ? {}
    : { attachments: [...attachments] };
}

const SELECT_SOURCE_MESSAGE = `SELECT payload FROM event_log.event
  WHERE id = $1 AND type = 'message.received' AND trust = 'user'`;

const sourcePayloadSchema = z.object({ attachments: attachmentsSchema.optional() });

function withoutSource(ref: AttachmentRef): AttachmentRef {
  const copy = { ...ref };
  delete copy.source;
  return copy;
}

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

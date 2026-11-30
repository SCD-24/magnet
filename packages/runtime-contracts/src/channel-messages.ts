import { z } from 'zod';
import { ulid, userUlid } from './ulid.js';

/** Most characters (after trimming) the text of one message may hold. */
export const MAX_TEXT_LENGTH = 8000;
const MAX_CONVERSATION_REF_LENGTH = 2048;
const MAX_EXTERNAL_USER_ID_LENGTH = 256;
/** Max items in one channel-gateway notify call. */
export const MAX_NOTIFY_ITEMS = 50;

/** Zod schema of a channel kind. */
export const channelKindSchema = z.enum(['slack', 'teams', 'email', 'sms']);

/** Channel kind: slack, teams, email or sms. */
export type ChannelKind = z.infer<typeof channelKindSchema>;

/** Zod schema of where a message came from / where a notification goes. */
export const channelOriginSchema = z.object({
  kind: channelKindSchema,
  conversationRef: z.string().max(MAX_CONVERSATION_REF_LENGTH),
  externalUserId: z.string().max(MAX_EXTERNAL_USER_ID_LENGTH),
});

/** Channel origin of a message. */
export type ChannelOrigin = z.infer<typeof channelOriginSchema>;

/** Max attachment references on one message. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** Reserved shared-file path prefix under which chat attachment bytes live. */
export const ATTACHMENT_PATH_PREFIX = 'uploads/';
const MAX_ATTACHMENT_PATH_LENGTH = 1024;
const MAX_ATTACHMENT_NAME_LENGTH = 255;
const MAX_MEDIA_TYPE_LENGTH = 255;
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Source label of a pasted-text attachment: the only source value a reference may carry. */
const PASTE_SOURCE = 'paste';
/** Media type a pasted-text attachment must have. */
const PASTE_MEDIA_TYPE = 'text/plain';

const attachmentRefBase = z.object({
  path: z
    .string()
    .max(MAX_ATTACHMENT_PATH_LENGTH)
    .refine(
      (p) =>
        p.startsWith(ATTACHMENT_PATH_PREFIX) &&
        p.length > ATTACHMENT_PATH_PREFIX.length &&
        !p.split('/').some((seg) => seg === '..' || seg === '.'),
      { error: `path must be a file under ${ATTACHMENT_PATH_PREFIX}` },
    ),
  version: z.number().int().positive(),
  sha256: z.string().regex(SHA256_HEX),
  name: z.string().min(1).max(MAX_ATTACHMENT_NAME_LENGTH),
  mediaType: z.string().min(1).max(MAX_MEDIA_TYPE_LENGTH),
  size: z.number().int().nonnegative(),
  /** Set only on pasted-text attachments sent from the web app. */
  source: z.literal(PASTE_SOURCE).optional(),
});

/**
 * Zod schema of a pinned reference to an uploaded shared file: the exact version and content
 * hash the sender attached. Bytes never travel in events; readers fetch them by reference.
 * A pasted-text reference (source 'paste') must be text/plain.
 */
export const attachmentRefSchema = attachmentRefBase.refine(
  (ref) => ref.source !== PASTE_SOURCE || ref.mediaType === PASTE_MEDIA_TYPE,
  { error: `a pasted attachment must be ${PASTE_MEDIA_TYPE}`, path: ['mediaType'] },
);

/** Pinned reference to an uploaded shared file attached to a message. */
export type AttachmentRef = z.infer<typeof attachmentRefSchema>;

/** Zod schema of the attachments list of one message (at most MAX_ATTACHMENTS_PER_MESSAGE). */
export const attachmentsSchema = z.array(attachmentRefSchema).max(MAX_ATTACHMENTS_PER_MESSAGE);

/** Object shape of message.received before the text-or-attachments rule; use for omit/extend. */
export const messageReceivedBaseSchema = z.object({
  channel: channelOriginSchema.optional(),
  threadId: ulid,
  text: z.string().trim().max(MAX_TEXT_LENGTH).default(''),
  targetAgentId: ulid.optional(),
  mentions: z.array(z.string()).default([]),
  attachments: attachmentsSchema.optional(),
  /** A side question: answered without joining the thread history. */
  side: z.boolean().optional(),
});

/**
 * Refinement shared by every schema built on messageReceivedBaseSchema: a message needs text or
 * at least one attachment.
 * @param m - parsed message fields.
 * @returns true when the message carries text or attachments.
 */
export function hasTextOrAttachments(m: { text: string; attachments?: unknown[] | undefined }) {
  return m.text.length > 0 || (m.attachments?.length ?? 0) > 0;
}

/** Zod schema of the message.received payload. */
export const messageReceivedSchema = messageReceivedBaseSchema.refine(hasTextOrAttachments, {
  error: 'message needs text or an attachment',
  path: ['text'],
});

/** Payload of message.received. */
export type MessageReceivedPayload = z.infer<typeof messageReceivedSchema>;

/** Zod schema of a channel-gateway inbound message request. */
export const channelMessageRequestSchema = z.object({
  userId: userUlid,
  threadId: ulid,
  text: z.string().trim().min(1).max(MAX_TEXT_LENGTH),
  channel: channelOriginSchema,
});

/** Channel-gateway inbound message request. */
export type ChannelMessageRequest = z.infer<typeof channelMessageRequestSchema>;

const notifyItemSchema = z.object({
  kind: z.enum(['reply', 'result', 'blocker', 'approval']),
  text: z.string().max(MAX_TEXT_LENGTH),
  approval: z
    .object({
      approvalId: z.string(),
      riskClass: z.string(),
      summary: z.string(),
      expiresAt: z.string(),
      code: z.string().optional(),
      // Decide in the web app only. channel-gateway builds the link from its own WEB_APP_URL;
      // a link is never accepted from the caller (a forged one is a phishing vector).
      webOnly: z.boolean().optional(),
    })
    .optional(),
});

/** Zod schema of a channel-gateway notify request. */
export const notifyRequestSchema = z.object({
  userId: userUlid,
  agentId: ulid,
  taskId: ulid.optional(),
  destination: channelOriginSchema,
  items: z.array(notifyItemSchema).min(1).max(MAX_NOTIFY_ITEMS),
});

/** Channel-gateway notify request. */
export type NotifyRequest = z.infer<typeof notifyRequestSchema>;

/** One item of a notify request. */
export type NotifyItem = z.infer<typeof notifyItemSchema>;

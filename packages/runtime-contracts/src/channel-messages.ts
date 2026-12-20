import { z } from 'zod';
import { ulid, userUlid } from './ulid.js';

export const MAX_TEXT_LENGTH = 8000;
const MAX_CONVERSATION_REF_LENGTH = 2048;
const MAX_EXTERNAL_USER_ID_LENGTH = 256;
export const MAX_NOTIFY_ITEMS = 50;

export const channelKindSchema = z.enum(['slack', 'teams', 'email', 'sms']);

export type ChannelKind = z.infer<typeof channelKindSchema>;

export const channelOriginSchema = z.object({
  kind: channelKindSchema,
  conversationRef: z.string().max(MAX_CONVERSATION_REF_LENGTH),
  externalUserId: z.string().max(MAX_EXTERNAL_USER_ID_LENGTH),
});

export type ChannelOrigin = z.infer<typeof channelOriginSchema>;

export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
export const ATTACHMENT_PATH_PREFIX = 'uploads/';
const MAX_ATTACHMENT_PATH_LENGTH = 1024;
const MAX_ATTACHMENT_NAME_LENGTH = 255;
const MAX_MEDIA_TYPE_LENGTH = 255;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const PASTE_SOURCE = 'paste';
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
  source: z.literal(PASTE_SOURCE).optional(),
});

export const attachmentRefSchema = attachmentRefBase.refine(
  (ref) => ref.source !== PASTE_SOURCE || ref.mediaType === PASTE_MEDIA_TYPE,
  { error: `a pasted attachment must be ${PASTE_MEDIA_TYPE}`, path: ['mediaType'] },
);

export type AttachmentRef = z.infer<typeof attachmentRefSchema>;

export const attachmentsSchema = z.array(attachmentRefSchema).max(MAX_ATTACHMENTS_PER_MESSAGE);

export const messageReceivedBaseSchema = z.object({
  channel: channelOriginSchema.optional(),
  threadId: ulid,
  text: z.string().trim().max(MAX_TEXT_LENGTH).default(''),
  targetAgentId: ulid.optional(),
  mentions: z.array(z.string()).default([]),
  attachments: attachmentsSchema.optional(),
  side: z.boolean().optional(),
});

export function hasTextOrAttachments(m: { text: string; attachments?: unknown[] | undefined }) {
  return m.text.length > 0 || (m.attachments?.length ?? 0) > 0;
}

export const messageReceivedSchema = messageReceivedBaseSchema.refine(hasTextOrAttachments, {
  error: 'message needs text or an attachment',
  path: ['text'],
});

export type MessageReceivedPayload = z.infer<typeof messageReceivedSchema>;

export const channelMessageRequestSchema = z.object({
  userId: userUlid,
  threadId: ulid,
  text: z.string().trim().min(1).max(MAX_TEXT_LENGTH),
  channel: channelOriginSchema,
});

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
      webOnly: z.boolean().optional(),
    })
    .optional(),
});

export const notifyRequestSchema = z.object({
  userId: userUlid,
  agentId: ulid,
  taskId: ulid.optional(),
  destination: channelOriginSchema,
  items: z.array(notifyItemSchema).min(1).max(MAX_NOTIFY_ITEMS),
});

export type NotifyRequest = z.infer<typeof notifyRequestSchema>;

export type NotifyItem = z.infer<typeof notifyItemSchema>;

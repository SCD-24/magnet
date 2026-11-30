import { z } from 'zod';
import { Zod3DatetimeOffset } from './errors.js';

/** Longest feedback text (mirrors the runtime.feedback_report CHECK). */
const FEEDBACK_TEXT_MAX = 5000;
const USER_AGENT_MAX = 512;
const PATH_MAX = 2048;
const APP_VERSION_MAX = 64;

const id = z.string().min(1);

/** What a feedback report is about. */
export const FeedbackKind = z.enum(['bug', 'idea', 'other']);
/** Inferred type of {@link FeedbackKind}. */
export type FeedbackKind = z.infer<typeof FeedbackKind>;

/** Where the report was sent from. Strict: no other keys, so nothing else (e.g. a token) is kept. */
export const FeedbackClient = z
  .object({
    userAgent: z.string().max(USER_AGENT_MAX).optional(),
    path: z.string().max(PATH_MAX).optional(),
    appVersion: z.string().max(APP_VERSION_MAX).optional(),
  })
  .strict();
/** Inferred type of {@link FeedbackClient}. */
export type FeedbackClient = z.infer<typeof FeedbackClient>;

/** Body of POST /v1/feedback; the text is trimmed. Strict. */
export const CreateFeedback = z
  .object({
    kind: FeedbackKind,
    text: z.string().trim().min(1).max(FEEDBACK_TEXT_MAX),
    threadId: id.optional(),
    agentId: id.optional(),
    client: FeedbackClient.optional(),
  })
  .strict();
/** Inferred type of {@link CreateFeedback}. */
export type CreateFeedback = z.infer<typeof CreateFeedback>;

/** One report as GET /v1/admin/feedback lists it. */
export const FeedbackReport = z.object({
  id,
  user_id: id,
  kind: FeedbackKind,
  text: z.string(),
  thread_id: id.nullable(),
  agent_id: id.nullable(),
  client: FeedbackClient.nullable(),
  created_at: Zod3DatetimeOffset,
});
/** Inferred type of {@link FeedbackReport}. */
export type FeedbackReport = z.infer<typeof FeedbackReport>;

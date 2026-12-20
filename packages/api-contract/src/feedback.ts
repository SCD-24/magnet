import { z } from 'zod';
import { Zod3DatetimeOffset } from './errors.js';

const FEEDBACK_TEXT_MAX = 5000;
const USER_AGENT_MAX = 512;
const PATH_MAX = 2048;
const APP_VERSION_MAX = 64;

const id = z.string().min(1);

export const FeedbackKind = z.enum(['bug', 'idea', 'other']);
export type FeedbackKind = z.infer<typeof FeedbackKind>;

export const FeedbackClient = z
  .object({
    userAgent: z.string().max(USER_AGENT_MAX).optional(),
    path: z.string().max(PATH_MAX).optional(),
    appVersion: z.string().max(APP_VERSION_MAX).optional(),
  })
  .strict();
export type FeedbackClient = z.infer<typeof FeedbackClient>;

export const CreateFeedback = z
  .object({
    kind: FeedbackKind,
    text: z.string().trim().min(1).max(FEEDBACK_TEXT_MAX),
    threadId: id.optional(),
    agentId: id.optional(),
    client: FeedbackClient.optional(),
  })
  .strict();
export type CreateFeedback = z.infer<typeof CreateFeedback>;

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
export type FeedbackReport = z.infer<typeof FeedbackReport>;

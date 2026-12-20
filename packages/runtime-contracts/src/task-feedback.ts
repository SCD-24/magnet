import { z } from 'zod';
import { ulid } from './ulid.js';

const MAX_LESSON_TITLE_LENGTH = 200;

export const taskFeedbackPayloadSchema = z.object({
  taskId: ulid,
  threadId: ulid,
  agentId: ulid,
  verdict: z.enum(['up', 'down']),
});

export type TaskFeedbackPayload = z.infer<typeof taskFeedbackPayloadSchema>;

export const brainLessonServedPayloadSchema = z.object({
  taskId: ulid,
  threadId: ulid,
  agentId: ulid,
  lessonId: ulid,
  servedId: ulid,
  stage: z.enum(['after_error', 'before_call']),
  title: z.string().max(MAX_LESSON_TITLE_LENGTH),
  workedCount: z.number().int().nonnegative(),
});

export type BrainLessonServedPayload = z.infer<typeof brainLessonServedPayloadSchema>;

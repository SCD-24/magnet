import { z } from 'zod';
import { ulid } from './ulid.js';

const MAX_LESSON_TITLE_LENGTH = 200;

/** Zod schema of the task.feedback payload: the user's thumbs up or down on one task's result. */
export const taskFeedbackPayloadSchema = z.object({
  taskId: ulid,
  threadId: ulid,
  agentId: ulid,
  verdict: z.enum(['up', 'down']),
});

/** Payload of task.feedback. */
export type TaskFeedbackPayload = z.infer<typeof taskFeedbackPayloadSchema>;

/** Zod schema of the brain.lesson_served payload: one lesson the brain served to a task. */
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

/** Payload of brain.lesson_served. */
export type BrainLessonServedPayload = z.infer<typeof brainLessonServedPayloadSchema>;

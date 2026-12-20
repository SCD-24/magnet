import { z } from 'zod';
import { ulid } from './ulid.js';

export const QUESTION_MAX_OPTIONS = 20;
export const QUESTION_OPTION_ID_MAX = 64;

const LABEL_MAX = 200;
const QUESTION_MAX = 2000;
const DESCRIPTION_MAX = 500;

const optionId = z.string().min(1).max(QUESTION_OPTION_ID_MAX);

export const questionOptionSchema = z.object({
  id: optionId,
  label: z.string().min(1).max(LABEL_MAX),
  description: z.string().max(DESCRIPTION_MAX).optional(),
});

export const questionAskedPayloadSchema = z.object({
  id: ulid,
  threadId: ulid,
  agentId: ulid,
  taskId: ulid.optional(),
  question: z.string().min(1).max(QUESTION_MAX),
  options: z.array(questionOptionSchema).min(1).max(QUESTION_MAX_OPTIONS),
  multiple: z.boolean().optional(),
  expiresAt: z.iso.datetime({ offset: true }),
});

export type QuestionAskedPayload = z.infer<typeof questionAskedPayloadSchema>;

export const questionAnsweredPayloadSchema = z.object({
  id: ulid,
  threadId: ulid,
  agentId: ulid,
  taskId: ulid.optional(),
  optionIds: z.array(optionId).min(1).max(QUESTION_MAX_OPTIONS),
});

export type QuestionAnsweredPayload = z.infer<typeof questionAnsweredPayloadSchema>;

export const questionExpiredPayloadSchema = z.object({ id: ulid, threadId: ulid });

export type QuestionExpiredPayload = z.infer<typeof questionExpiredPayloadSchema>;

export const QUESTION_ANSWERED_SIGNAL = 'questionAnswered';

export const questionAnsweredSignalSchema = z.object({
  questionId: ulid,
  optionIds: z.array(optionId).min(1).max(QUESTION_MAX_OPTIONS),
});

export type QuestionAnsweredSignal = z.infer<typeof questionAnsweredSignalSchema>;

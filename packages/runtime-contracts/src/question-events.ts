import { z } from 'zod';
import { ulid } from './ulid.js';

/** Most options one question can offer. */
export const QUESTION_MAX_OPTIONS = 20;
/** Longest option id, in characters. */
export const QUESTION_OPTION_ID_MAX = 64;

/** Longest option label, question text and option description, in characters. */
const LABEL_MAX = 200;
const QUESTION_MAX = 2000;
const DESCRIPTION_MAX = 500;

const optionId = z.string().min(1).max(QUESTION_OPTION_ID_MAX);

/** One choice of a question. */
export const questionOptionSchema = z.object({
  id: optionId,
  label: z.string().min(1).max(LABEL_MAX),
  description: z.string().max(DESCRIPTION_MAX).optional(),
});

/**
 * Payload of question.asked: an agent's question with options, shown in `threadId` (a thread or a
 * room). `threadId` is the thread the event is read in and streamed on; `taskId` is the task that
 * waits for the answer, when there is one. The event's user_id is the user who may answer.
 */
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

/** Payload of question.asked. */
export type QuestionAskedPayload = z.infer<typeof questionAskedPayloadSchema>;

/**
 * Payload of question.answered: the option ids the user chose, written once per question by
 * Platform API (`POST /v1/questions/:id/answer`) so that every open client updates. `threadId`
 * and `agentId` are copied from the question.asked event.
 */
export const questionAnsweredPayloadSchema = z.object({
  id: ulid,
  threadId: ulid,
  agentId: ulid,
  taskId: ulid.optional(),
  optionIds: z.array(optionId).min(1).max(QUESTION_MAX_OPTIONS),
});

/** Payload of question.answered. */
export type QuestionAnsweredPayload = z.infer<typeof questionAnsweredPayloadSchema>;

/** Payload of question.expired: the question was not answered in time and can no longer be. */
export const questionExpiredPayloadSchema = z.object({ id: ulid, threadId: ulid });

/** Payload of question.expired. */
export type QuestionExpiredPayload = z.infer<typeof questionExpiredPayloadSchema>;

/** Temporal signal agent-runtime sends a task workflow when its waiting question is answered. */
export const QUESTION_ANSWERED_SIGNAL = 'questionAnswered';

/**
 * Payload of the questionAnswered signal: the question and the option ids the user chose, as
 * recorded in question.answered. Option ids are not trusted here; the label lookup keeps only ids
 * that belong to the stored question.
 */
export const questionAnsweredSignalSchema = z.object({
  questionId: ulid,
  optionIds: z.array(optionId).min(1).max(QUESTION_MAX_OPTIONS),
});

/** Payload of the questionAnswered signal. */
export type QuestionAnsweredSignal = z.infer<typeof questionAnsweredSignalSchema>;

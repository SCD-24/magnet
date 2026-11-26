import { QUESTION_MAX_OPTIONS, QUESTION_OPTION_ID_MAX } from '@magnet/runtime-contracts';
import { z } from 'zod';

/**
 * Body of `POST /v1/questions/{id}/answer`: the ids of the options chosen. One id for a
 * single-choice question; repeated ids count once. The server checks them against the question.
 */
export const AnswerQuestionRequest = z
  .object({
    optionIds: z
      .array(z.string().min(1).max(QUESTION_OPTION_ID_MAX))
      .min(1)
      .max(QUESTION_MAX_OPTIONS),
  })
  .strict();
/** Inferred type of {@link AnswerQuestionRequest}. */
export type AnswerQuestionRequest = z.infer<typeof AnswerQuestionRequest>;

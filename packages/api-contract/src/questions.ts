import { QUESTION_MAX_OPTIONS, QUESTION_OPTION_ID_MAX } from '@magnet/runtime-contracts';
import { z } from 'zod';

export const AnswerQuestionRequest = z
  .object({
    optionIds: z
      .array(z.string().min(1).max(QUESTION_OPTION_ID_MAX))
      .min(1)
      .max(QUESTION_MAX_OPTIONS),
  })
  .strict();
export type AnswerQuestionRequest = z.infer<typeof AnswerQuestionRequest>;

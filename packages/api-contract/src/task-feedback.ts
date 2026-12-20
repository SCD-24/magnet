import { z } from 'zod';

const verdict = z.enum(['up', 'down']);

export const TaskFeedbackRequest = z.object({ verdict }).strict();
export type TaskFeedbackRequest = z.infer<typeof TaskFeedbackRequest>;

export const TaskFeedbackResponse = z.object({ taskId: z.string(), verdict });
export type TaskFeedbackResponse = z.infer<typeof TaskFeedbackResponse>;

import { z } from 'zod';

/** A user's thumbs up or down on a finished task. */
const verdict = z.enum(['up', 'down']);

/** Body of `POST /v1/tasks/{taskId}/feedback`. */
export const TaskFeedbackRequest = z.object({ verdict }).strict();
/** Inferred type of {@link TaskFeedbackRequest}. */
export type TaskFeedbackRequest = z.infer<typeof TaskFeedbackRequest>;

/** Response of `POST /v1/tasks/{taskId}/feedback`: the stored verdict, which is the first one cast. */
export const TaskFeedbackResponse = z.object({ taskId: z.string(), verdict });
/** Inferred type of {@link TaskFeedbackResponse}. */
export type TaskFeedbackResponse = z.infer<typeof TaskFeedbackResponse>;

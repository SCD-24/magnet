import { z } from 'zod';

const iso = z.string();

/** The task whose progress a status answer describes. */
const subject = z.object({
  /** 'own' is the asked task; 'ahead' is the task the asked one waits behind (state `queued`). */
  relation: z.enum(['own', 'ahead']),
  /** False when the caller must not see the task's details: the client shows a generic busy line. */
  visible: z.boolean(),
  startedAt: iso,
  lastEventAt: iso.nullable(),
});

/** A tool call that has started and not yet ended. */
const current = z.object({ toolRef: z.string(), action: z.string(), startedAt: iso });

/** A tool call that waits for the user's approval. */
const approval = z.object({ toolRef: z.string(), action: z.string() });

/** A question the task waits on for the user's answer: asked, not answered, not yet expired. */
const question = z.object({ askedAt: iso, expiresAt: iso });

/**
 * Response of `GET /v1/tasks/{taskId}/status`: a read-only summary of a task's progress built from
 * the event log. Never carries tool inputs, tool outputs or model text.
 */
export const TaskStatusResponse = z.object({
  /** Server time of the read; durations in the answer are measured against it. */
  asOf: iso,
  state: z.enum(['running', 'queued', 'awaiting_approval', 'finished']),
  /** Absent once the task has finished. */
  subject: subject.nullable(),
  current: current.nullable(),
  stepsDone: z.number().int().nonnegative(),
  stepsFailed: z.number().int().nonnegative(),
  approval: approval.nullable(),
  /**
   * Set while the described task waits for the user's answer to an open question. `state` is then
   * `awaiting_approval` (the task's stored status), or `queued` when the asked task waits behind it.
   */
  question: question.nullable().optional(),
});
/** Inferred type of {@link TaskStatusResponse}. */
export type TaskStatusResponse = z.infer<typeof TaskStatusResponse>;

import { z } from 'zod';

const iso = z.string();

const subject = z.object({
  relation: z.enum(['own', 'ahead']),
  visible: z.boolean(),
  startedAt: iso,
  lastEventAt: iso.nullable(),
});

const current = z.object({ toolRef: z.string(), action: z.string(), startedAt: iso });

const approval = z.object({ toolRef: z.string(), action: z.string() });

const question = z.object({ askedAt: iso, expiresAt: iso });

export const TaskStatusResponse = z.object({
  asOf: iso,
  state: z.enum(['running', 'queued', 'awaiting_approval', 'finished']),
  subject: subject.nullable(),
  current: current.nullable(),
  stepsDone: z.number().int().nonnegative(),
  stepsFailed: z.number().int().nonnegative(),
  approval: approval.nullable(),
  question: question.nullable().optional(),
});
export type TaskStatusResponse = z.infer<typeof TaskStatusResponse>;

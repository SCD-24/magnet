import { z } from 'zod';
import { ulid } from './ulid.js';

export const WORK_ITEM_MAX_RECIPIENTS = 3;
export const WORK_ITEM_MAX_TAINT_LABELS = 8;
const TAINT_LABEL_MAX = 32;

export const workItemStateSchema = z.enum(['open', 'in_progress', 'waiting', 'blocked', 'done']);

export type WorkItemState = z.infer<typeof workItemStateSchema>;

export const workItemTransitionedPayloadSchema = z.strictObject({
  itemId: ulid,
  userId: ulid,
  rev: z.number().int().min(1),
  from: workItemStateSchema,
  to: workItemStateSchema,
  actorAgentId: ulid,
  actorTaskId: ulid,
  recipientAgentIds: z.array(ulid).max(WORK_ITEM_MAX_RECIPIENTS),
  refChanged: z.boolean(),
  taint: z.array(z.string().min(1).max(TAINT_LABEL_MAX)).max(WORK_ITEM_MAX_TAINT_LABELS),
  threadId: ulid.optional(),
});

export type WorkItemTransitionedPayload = z.infer<typeof workItemTransitionedPayloadSchema>;

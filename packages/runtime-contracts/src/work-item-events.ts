import { z } from 'zod';
import { ulid } from './ulid.js';

/** Most agents one transition addresses: an item has an owner, an assigner and one it waits on. */
export const WORK_ITEM_MAX_RECIPIENTS = 3;
/** Most taint labels the event carries, and the longest one. */
export const WORK_ITEM_MAX_TAINT_LABELS = 8;
const TAINT_LABEL_MAX = 32;

/** The five states of a work item. */
export const workItemStateSchema = z.enum(['open', 'in_progress', 'waiting', 'blocked', 'done']);

/** A work item state. */
export type WorkItemState = z.infer<typeof workItemStateSchema>;

/**
 * Payload of work_item.transitioned, appended by the work-item functions of operational-store in
 * the transaction of the change (ADR 0003, ids and states only, never item text). `recipientAgentIds`
 * are the agents the change addresses, computed in SQL, never the actor. `taint` holds the labels
 * of the acting round, so a wake can pass them on. `threadId` is the item's origin thread when it
 * has one: the subscriber reads a task's thread from its source event's payload. The schema is
 * strict: a key it does not name fails the parse.
 */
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

/** Payload of work_item.transitioned. */
export type WorkItemTransitionedPayload = z.infer<typeof workItemTransitionedPayloadSchema>;

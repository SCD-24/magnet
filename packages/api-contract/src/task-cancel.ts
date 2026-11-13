import { TASK_CANCEL_MAX_TASKS } from '@magnet/runtime-contracts';
import { z } from 'zod';

/** Crockford base32 ULID; the first char is 0-7 because a ULID is 128 bits. */
const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** A task id (ULID). */
const taskId = z.string().regex(ULID_PATTERN, 'task_ids must be task ids');
/** One to TASK_CANCEL_MAX_TASKS task ids. */
const taskIds = z.array(taskId).min(1).max(TASK_CANCEL_MAX_TASKS);

/** Body of `POST /v1/tasks:cancel`: the caller's tasks to stop. */
export const CancelTasksRequest = z.object({ task_ids: taskIds }).strict();
/** Inferred type of {@link CancelTasksRequest}. */
export type CancelTasksRequest = z.infer<typeof CancelTasksRequest>;

/** Response (202) of `POST /v1/tasks:cancel`: the task ids whose cancellation was requested. */
export const CancelTasksResponse = z.object({ task_ids: taskIds });
/** Inferred type of {@link CancelTasksResponse}. */
export type CancelTasksResponse = z.infer<typeof CancelTasksResponse>;

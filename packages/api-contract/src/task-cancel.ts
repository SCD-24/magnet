import { TASK_CANCEL_MAX_TASKS } from '@magnet/runtime-contracts';
import { z } from 'zod';

const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const taskId = z.string().regex(ULID_PATTERN, 'task_ids must be task ids');
const taskIds = z.array(taskId).min(1).max(TASK_CANCEL_MAX_TASKS);

export const CancelTasksRequest = z.object({ task_ids: taskIds }).strict();
export type CancelTasksRequest = z.infer<typeof CancelTasksRequest>;

export const CancelTasksResponse = z.object({ task_ids: taskIds });
export type CancelTasksResponse = z.infer<typeof CancelTasksResponse>;

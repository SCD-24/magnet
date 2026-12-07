/**
 * The clearTaskScratch activity: asks the computer runtime to remove the folder
 * ~/scratch/<task_id> of a task that ended. The computer runtime never wakes a VM for it: a clear
 * for one that is not running is queued there.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import { ApplicationFailure } from '@temporalio/activity';

/** Longest one ClearTaskScratch call may take, in milliseconds. */
export const SCRATCH_CLEAR_RPC_TIMEOUT_MS = 10_000;

/** Refusals that asking again cannot change, so they are not retried. */
const PERMANENT: ReadonlySet<Code> = new Set([
  Code.InvalidArgument,
  Code.PermissionDenied,
  Code.FailedPrecondition,
  Code.Unauthenticated,
  Code.Unimplemented,
]);

/** A task and the agent whose computer holds its scratch folder. */
export interface ScratchIds {
  userId: string;
  agentId: string;
  taskId: string;
}

/** The slice of the computer-runtime client this activity needs. */
export interface ScratchClearClient {
  clearTaskScratch(req: ScratchIds, options: { timeoutMs: number }): Promise<unknown>;
}

/** The scratch cleanup activity. */
export interface ScratchActivities {
  clearTaskScratch(ids: ScratchIds): Promise<void>;
}

/**
 * Create the scratch cleanup activity.
 * @param computer - computer-runtime client; unset (none configured) makes the activity a no-op.
 */
export function scratchActivities(computer?: Partial<ScratchClearClient>): ScratchActivities {
  return {
    async clearTaskScratch({ userId, agentId, taskId }) {
      try {
        await computer?.clearTaskScratch?.(
          { userId, agentId, taskId },
          { timeoutMs: SCRATCH_CLEAR_RPC_TIMEOUT_MS },
        );
      } catch (error) {
        const { code, message } = ConnectError.from(error);
        if (PERMANENT.has(code)) throw ApplicationFailure.nonRetryable(message);
        throw error;
      }
    },
  };
}

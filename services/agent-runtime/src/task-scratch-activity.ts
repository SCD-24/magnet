import { Code, ConnectError } from '@connectrpc/connect';
import { ApplicationFailure } from '@temporalio/activity';

export const SCRATCH_CLEAR_RPC_TIMEOUT_MS = 10_000;

const PERMANENT: ReadonlySet<Code> = new Set([
  Code.InvalidArgument,
  Code.PermissionDenied,
  Code.FailedPrecondition,
  Code.Unauthenticated,
  Code.Unimplemented,
]);

export interface ScratchIds {
  userId: string;
  agentId: string;
  taskId: string;
}

export interface ScratchClearClient {
  clearTaskScratch(req: ScratchIds, options: { timeoutMs: number }): Promise<unknown>;
}

export interface ScratchActivities {
  clearTaskScratch(ids: ScratchIds): Promise<void>;
}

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

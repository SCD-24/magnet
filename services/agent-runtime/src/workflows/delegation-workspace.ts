import { isCancellation, proxyActivities } from '@temporalio/workflow';
import { AGENT_RUNTIME_QUEUE } from '@magnet/runtime-contracts';
import type {
  PrepareSubAgentResult,
  PrepareSubAgentWorkspaceResult,
  RuntimeActivities,
  SpawnCall,
  TaskWorkflowInput,
} from '@magnet/runtime-contracts';
import type { DelegationActivities } from './delegation-wait.js';

/** Attempts at making one folder; the VM call is idempotent on the spawn's request id. */
const WORKSPACE_MAX_ATTEMPTS = 3;

/** The error of a folder whose activity failed after its retries. */
const FOLDER_FAILED_TEXT = 'workspace: the working folder could not be made';

// Longer than the other runtime activities: the VM may clone a worktree. Same queue as `runtime`.
const workspace = proxyActivities<Required<Pick<RuntimeActivities, 'prepareSubAgentWorkspace'>>>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '200s',
  retry: { maximumAttempts: WORKSPACE_MAX_ATTEMPTS },
});

type Started = Extract<PrepareSubAgentResult, { status: 'started' }>;

/** The folder activity's answer; a failure after its retries is a failed folder, never thrown. */
async function makeFolder(
  input: TaskWorkflowInput,
  call: SpawnCall,
  res: Started,
): Promise<PrepareSubAgentWorkspaceResult> {
  try {
    return await workspace.prepareSubAgentWorkspace({
      ...{ userId: input.userId, parentAgentId: input.ownerAgentId, subAgentId: res.subAgentId },
      ...{ requestId: call.requestId, childInput: res.childInput },
    });
  } catch (error) {
    if (isCancellation(error)) throw error;
    return { status: 'failed', error: FOLDER_FAILED_TEXT };
  }
}

/** End a sub-agent whose folder could not be made as failed; endSubAgents catches a lost one. */
async function endFailed(
  input: TaskWorkflowInput,
  res: Started,
  acts: DelegationActivities,
): Promise<void> {
  try {
    await acts.collectSubAgentResult({
      ...{ userId: input.userId, taskId: input.taskId, parentAgentId: input.ownerAgentId },
      ...{ subAgentId: res.subAgentId, childTaskId: res.childTaskId, name: res.name },
      outcome: 'failed',
    });
  } catch (error) {
    if (isCancellation(error)) throw error;
  }
}

/**
 * A started spawn ready to run. One without `workspace` is returned as is. One whose folder is
 * pending has it made first (prepareSubAgentWorkspace) and is returned with the child input that
 * names the folder; a folder that cannot be made ends the sub-agent as failed (collected like a
 * failed child) and becomes a refusal, so no child is started.
 *
 * Replay: the folder activity is scheduled only for a recorded prepare result carrying
 * `workspace: 'pending'`, which no result recorded before it existed carries, so histories
 * recorded earlier replay unchanged and no patch marker is needed.
 * @param input - the parent's task input.
 * @param call - the spawn call (its request id is the folder's idempotency key).
 * @param res - the started prepare result.
 * @param acts - the delegation activities (collectSubAgentResult).
 * @returns the result to file: started, or rejected with why the sub-agent was not started.
 */
export async function readyChild(
  input: TaskWorkflowInput,
  call: SpawnCall,
  res: Started,
  acts: DelegationActivities,
): Promise<PrepareSubAgentResult> {
  if (res.workspace === undefined) return res;
  const made = await makeFolder(input, call, res);
  if (made.status === 'ready') return { ...res, childInput: made.childInput };
  await endFailed(input, res, acts);
  return { status: 'rejected', error: `sub-agent ${res.name} was not started: ${made.error}` };
}

import { isCancellation, proxyActivities } from '@temporalio/workflow';
import { AGENT_RUNTIME_QUEUE } from '@magnet/runtime-contracts';
import type {
  MergeSubAgentWorkspacesResult,
  PrepareSubAgentResult,
  PrepareSubAgentWorkspaceResult,
  RuntimeActivities,
  SpawnCall,
  TaskWorkflowInput,
  ToolResultModelBlock,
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

/** Attempts at merging a round; the VM call is idempotent on the merge request id. */
const MERGE_MAX_ATTEMPTS = 2;

/** The line of a sub-agent whose round could not be merged after the activity's retries. */
const MERGE_FAILED_TEXT = 'Not merged: the branches could not be merged now; they are kept.';

// Longer still: the VM merges every branch of the round. Same queue as `runtime`.
const merging = proxyActivities<Required<Pick<RuntimeActivities, 'mergeSubAgentWorkspaces'>>>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '600s',
  retry: { maximumAttempts: MERGE_MAX_ATTEMPTS },
});

type Started = Extract<PrepareSubAgentResult, { status: 'started' }>;

/** A started call of a round, as the fan-in holds it; only a spawn can carry a folder. */
type RoundCall = { kind: 'spawn'; call: SpawnCall; res: Started } | { kind: 'delegate' };

/** A spawn of the round whose sub-agent has a folder, with its place among the round's blocks. */
interface FolderSpawn {
  index: number;
  subAgentId: string;
  requestId: string;
}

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

/** The round's spawns whose prepare result carries `workspace`, in block order. */
function folderSpawns(prepared: readonly RoundCall[]): FolderSpawn[] {
  return prepared.flatMap((p, index) =>
    p.kind === 'spawn' && p.res.workspace !== undefined
      ? [{ index, subAgentId: p.res.subAgentId, requestId: p.call.requestId }]
      : [],
  );
}

/** The merge activity's answer; a failure after its retries gives each spawn the kept line. */
async function mergeLines(
  input: TaskWorkflowInput,
  spawns: FolderSpawn[],
): Promise<MergeSubAgentWorkspacesResult> {
  try {
    return await merging.mergeSubAgentWorkspaces({
      ...{ userId: input.userId, taskId: input.taskId, parentAgentId: input.ownerAgentId },
      subAgentIds: spawns.map((s) => s.subAgentId),
      requestId: spawns[0]?.requestId ?? '',
    });
  } catch (error) {
    if (isCancellation(error)) throw error;
    return {
      notes: spawns.map((s) => ({ subAgentId: s.subAgentId, note: MERGE_FAILED_TEXT })),
      extra: '',
    };
  }
}

/**
 * Merge the round's sub-agent branches before the parent resumes. A round with no spawn whose
 * prepare result carries `workspace` returns the blocks untouched and schedules nothing, so
 * histories recorded before the merge existed replay unchanged. Otherwise it calls
 * mergeSubAgentWorkspaces once and appends each sub-agent's runtime-written line to its block
 * after a blank line, outside the framed answer; `extra` goes on the last of them. A merge that
 * fails never fails the parent's task.
 * @param input - the parent's task input.
 * @param prepared - the round's started calls, in block order.
 * @param blocks - the round's collected tool results, one per started call.
 * @returns the blocks with the merge lines appended.
 */
export async function mergeRound(
  input: TaskWorkflowInput,
  prepared: readonly RoundCall[],
  blocks: ToolResultModelBlock[],
): Promise<ToolResultModelBlock[]> {
  const spawns = folderSpawns(prepared);
  const last = spawns[spawns.length - 1];
  if (last === undefined) return blocks;
  const { notes, extra } = await mergeLines(input, spawns);
  const out = [...blocks];
  for (const s of spawns) {
    const note = notes.find((n) => n.subAgentId === s.subAgentId)?.note ?? '';
    const lines = [note, s === last ? extra : ''].filter((l) => l !== '');
    const block = out[s.index];
    if (block !== undefined && lines.length > 0) {
      out[s.index] = { ...block, content: [block.content, ...lines].join('\n\n') };
    }
  }
  return out;
}

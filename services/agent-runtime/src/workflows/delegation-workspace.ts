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

const WORKSPACE_MAX_ATTEMPTS = 3;

const FOLDER_FAILED_TEXT = 'workspace: the working folder could not be made';

const workspace = proxyActivities<Required<Pick<RuntimeActivities, 'prepareSubAgentWorkspace'>>>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '200s',
  retry: { maximumAttempts: WORKSPACE_MAX_ATTEMPTS },
});

const MERGE_MAX_ATTEMPTS = 2;

const MERGE_FAILED_TEXT = 'Not merged: the branches could not be merged now; they are kept.';

const merging = proxyActivities<Required<Pick<RuntimeActivities, 'mergeSubAgentWorkspaces'>>>({
  taskQueue: AGENT_RUNTIME_QUEUE,
  startToCloseTimeout: '600s',
  retry: { maximumAttempts: MERGE_MAX_ATTEMPTS },
});

type Started = Extract<PrepareSubAgentResult, { status: 'started' }>;

type RoundCall = { kind: 'spawn'; call: SpawnCall; res: Started } | { kind: 'delegate' };

interface FolderSpawn {
  index: number;
  subAgentId: string;
  requestId: string;
}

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

function folderSpawns(prepared: readonly RoundCall[]): FolderSpawn[] {
  return prepared.flatMap((p, index) =>
    p.kind === 'spawn' && p.res.workspace !== undefined
      ? [{ index, subAgentId: p.res.subAgentId, requestId: p.call.requestId }]
      : [],
  );
}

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

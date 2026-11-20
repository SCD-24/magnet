import { Code, ConnectError } from '@connectrpc/connect';
import { SubAgentMergeOutcome, SubAgentMergeTarget } from '@magnet/guard-proto';
import type { GrpcClients } from './runtime-clients.js';
import { WorkspaceRefused } from './sub-agent-workspace.js';
import type {
  WorkspaceClient,
  WorkspaceMergeAnswer,
  WorkspaceMergeOutcome,
} from './sub-agent-workspace.js';

/** The slice of the computer-runtime client the working folders need. */
export type ComputerWorkspaceClient = Pick<
  NonNullable<GrpcClients['computer']>,
  'prepareSubAgentWorkspace' | 'finishSubAgentWorkspace' | 'mergeSubAgentWorkspaces'
>;

/** PrepareSubAgentWorkspace deadline: computer-runtime bounds the VM call at 150 s. */
export const PREPARE_WORKSPACE_TIMEOUT_MS = 160_000;

/** FinishSubAgentWorkspace deadline: computer-runtime bounds the VM call at 150 s. */
export const FINISH_WORKSPACE_TIMEOUT_MS = 160_000;

/** MergeSubAgentWorkspaces deadline: computer-runtime bounds the VM call at 540 s. */
export const MERGE_WORKSPACES_TIMEOUT_MS = 560_000;

/** The proto merge targets by name; UNSPECIFIED is not among them. */
const MERGE_TARGETS: Readonly<
  Partial<Record<SubAgentMergeTarget, WorkspaceMergeAnswer['target']>>
> = {
  [SubAgentMergeTarget.UPDATED]: 'updated',
  [SubAgentMergeTarget.UNCHANGED]: 'unchanged',
  [SubAgentMergeTarget.BUSY]: 'busy',
};

/** The proto merge outcomes by name; UNSPECIFIED is not among them. */
const MERGE_OUTCOMES: Readonly<Partial<Record<SubAgentMergeOutcome, WorkspaceMergeOutcome>>> = {
  [SubAgentMergeOutcome.MERGED]: 'merged',
  [SubAgentMergeOutcome.CONFLICT]: 'conflict',
  [SubAgentMergeOutcome.UNCOMMITTED]: 'uncommitted',
  [SubAgentMergeOutcome.MISSING]: 'missing',
  [SubAgentMergeOutcome.FAILED]: 'failed',
  [SubAgentMergeOutcome.SKIPPED]: 'skipped',
};

/** gRPC codes that are a verdict on the request: a retry would be refused the same way. */
const REFUSED_CODES: ReadonlySet<Code> = new Set([
  Code.FailedPrecondition,
  Code.InvalidArgument,
  Code.PermissionDenied,
]);

/** The refusal messages of the Computer RPC contract; any other refusal is 'refused'. */
const REFUSAL_CODES: ReadonlySet<string> = new Set([
  'vm_image_outdated',
  'workspace_git_failed',
  'workspace_refused',
  'workspace_no_git',
  'workspace_target_missing',
  'vm_not_running',
]);

const UNKNOWN_REFUSAL = 'refused';

/** A refusal as WorkspaceRefused; every other error as it is, so the activity retries. */
function mapped(error: unknown): unknown {
  if (!(error instanceof ConnectError) || !REFUSED_CODES.has(error.code)) return error;
  const code = REFUSAL_CODES.has(error.rawMessage) ? error.rawMessage : UNKNOWN_REFUSAL;
  return new WorkspaceRefused(code);
}

/** The call's answer, or its error mapped by {@link mapped}. */
async function refusable<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    throw mapped(error);
  }
}

/** PrepareSubAgentWorkspace; an omitted `repoPath` is sent as an empty repo_path (a folder). */
function prepareWith(client: ComputerWorkspaceClient): WorkspaceClient['prepare'] {
  return async (req) => {
    const { userId, agentId, subAgentId, baseRef, requestId } = req;
    const ids = { userId, agentId, subAgentId, repoPath: req.repoPath ?? '' };
    const res = await refusable(
      client.prepareSubAgentWorkspace(
        { ...ids, baseRef, requestId },
        { timeoutMs: PREPARE_WORKSPACE_TIMEOUT_MS },
      ),
    );
    const kind = res.kind === 'worktree' ? 'worktree' : 'folder';
    return { path: res.path, kind, branch: res.branch, baseSha: res.baseSha };
  };
}

/** FinishSubAgentWorkspace; an omitted `repoPath` is sent as an empty repo_path (a folder). */
function finishWith(client: ComputerWorkspaceClient): WorkspaceClient['finish'] {
  return async (req) => {
    const { userId, agentId, subAgentId, baseSha } = req;
    const res = await refusable(
      client.finishSubAgentWorkspace(
        { userId, agentId, subAgentId, repoPath: req.repoPath ?? '', baseSha },
        { timeoutMs: FINISH_WORKSPACE_TIMEOUT_MS },
      ),
    );
    return { kept: res.kept, headSha: res.headSha };
  };
}

/** A proto enum value mapped by name; an UNSPECIFIED or unknown value is an error. */
function named<K extends number, V>(
  table: Readonly<Partial<Record<K, V>>>,
  value: K,
  of: string,
): V {
  const mapped = table[value];
  if (mapped === undefined) throw new Error(`merge answer: unspecified ${of} ${String(value)}`);
  return mapped;
}

/** MergeSubAgentWorkspaces; each branch is sent with its stored head commit, or ''. */
function mergeWith(client: ComputerWorkspaceClient): NonNullable<WorkspaceClient['merge']> {
  return async (req) => {
    const res = await refusable(
      client.mergeSubAgentWorkspaces(req, { timeoutMs: MERGE_WORKSPACES_TIMEOUT_MS }),
    );
    return {
      target: named(MERGE_TARGETS, res.target, 'target'),
      headSha: res.headSha,
      results: res.results.map((r) => ({
        subAgentId: r.subAgentId,
        outcome: named(MERGE_OUTCOMES, r.outcome, 'outcome'),
        conflictFiles: [...r.conflictFiles],
        truncated: r.conflictFilesTruncated,
      })),
    };
  };
}

/**
 * The working-folder operations over the Computer RPC. A FAILED_PRECONDITION, INVALID_ARGUMENT
 * or PERMISSION_DENIED answer is thrown as WorkspaceRefused with the contract's message as its
 * code ('refused' for any other message); every other error is thrown as it is.
 * @param client - the computer-runtime client.
 * @returns the WorkspaceClient the sub-agent activities use.
 */
export function computerWorkspaces(client: ComputerWorkspaceClient): WorkspaceClient {
  return { prepare: prepareWith(client), finish: finishWith(client), merge: mergeWith(client) };
}

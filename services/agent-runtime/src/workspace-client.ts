import { Code, ConnectError } from '@connectrpc/connect';
import { SubAgentMergeOutcome, SubAgentMergeTarget } from '@magnet/guard-proto';
import type { GrpcClients } from './runtime-clients.js';
import { WorkspaceRefused } from './sub-agent-workspace.js';
import type {
  WorkspaceClient,
  WorkspaceMergeAnswer,
  WorkspaceMergeOutcome,
} from './sub-agent-workspace.js';

export type ComputerWorkspaceClient = Pick<
  NonNullable<GrpcClients['computer']>,
  'prepareSubAgentWorkspace' | 'finishSubAgentWorkspace' | 'mergeSubAgentWorkspaces'
>;

export const PREPARE_WORKSPACE_TIMEOUT_MS = 160_000;

export const FINISH_WORKSPACE_TIMEOUT_MS = 160_000;

export const MERGE_WORKSPACES_TIMEOUT_MS = 560_000;

const MERGE_TARGETS: Readonly<
  Partial<Record<SubAgentMergeTarget, WorkspaceMergeAnswer['target']>>
> = {
  [SubAgentMergeTarget.UPDATED]: 'updated',
  [SubAgentMergeTarget.UNCHANGED]: 'unchanged',
  [SubAgentMergeTarget.BUSY]: 'busy',
};

const MERGE_OUTCOMES: Readonly<Partial<Record<SubAgentMergeOutcome, WorkspaceMergeOutcome>>> = {
  [SubAgentMergeOutcome.MERGED]: 'merged',
  [SubAgentMergeOutcome.CONFLICT]: 'conflict',
  [SubAgentMergeOutcome.UNCOMMITTED]: 'uncommitted',
  [SubAgentMergeOutcome.MISSING]: 'missing',
  [SubAgentMergeOutcome.FAILED]: 'failed',
  [SubAgentMergeOutcome.SKIPPED]: 'skipped',
};

const REFUSED_CODES: ReadonlySet<Code> = new Set([
  Code.FailedPrecondition,
  Code.InvalidArgument,
  Code.PermissionDenied,
]);

const REFUSAL_CODES: ReadonlySet<string> = new Set([
  'vm_image_outdated',
  'workspace_git_failed',
  'workspace_refused',
  'workspace_no_git',
  'workspace_target_missing',
  'vm_not_running',
]);

const UNKNOWN_REFUSAL = 'refused';

function mapped(error: unknown): unknown {
  if (!(error instanceof ConnectError) || !REFUSED_CODES.has(error.code)) return error;
  const code = REFUSAL_CODES.has(error.rawMessage) ? error.rawMessage : UNKNOWN_REFUSAL;
  return new WorkspaceRefused(code);
}

async function refusable<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    throw mapped(error);
  }
}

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

function named<K extends number, V>(
  table: Readonly<Partial<Record<K, V>>>,
  value: K,
  of: string,
): V {
  const mapped = table[value];
  if (mapped === undefined) throw new Error(`merge answer: unspecified ${of} ${String(value)}`);
  return mapped;
}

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

export function computerWorkspaces(client: ComputerWorkspaceClient): WorkspaceClient {
  return { prepare: prepareWith(client), finish: finishWith(client), merge: mergeWith(client) };
}

/**
 * The VM operations that give a sub-agent its own working folder, called over the Computer RPC.
 * Without a client the runtime refuses a spawn that asks for isolation and leaves folders alone.
 */
export interface WorkspaceClient {
  /**
   * Create the folder for a sub-agent: a git worktree of `repoPath` at `baseRef` on its own branch,
   * or an empty folder without `repoPath`. Idempotent on `requestId`. Throws WorkspaceRefused when
   * the VM refuses; any other error is a failure worth retrying.
   */
  prepare(req: {
    userId: string;
    agentId: string;
    subAgentId: string;
    repoPath?: string;
    baseRef: string;
    requestId: string;
  }): Promise<{ path: string; kind: 'worktree' | 'folder'; branch: string; baseSha: string }>;
  /**
   * End a sub-agent's folder. The VM removes it only when its HEAD is on its own branch, that
   * branch is still at `baseSha` and the folder is clean; otherwise it is kept and `headSha` is the
   * branch's commit. A folder has no repository and an empty `baseSha`.
   */
  finish(req: {
    userId: string;
    agentId: string;
    subAgentId: string;
    repoPath?: string;
    baseSha: string;
  }): Promise<{ kept: boolean; headSha: string }>;
  /**
   * Merge sub-agent branches into `targetBranch` of `repoPath`, in the order given; each branch
   * carries the head commit stored when its folder ended, or ''. Idempotent on `requestId`. A
   * merged branch and its folder are removed by the VM; every other branch stays. Throws
   * WorkspaceRefused when the VM refuses.
   */
  merge?(req: {
    userId: string;
    agentId: string;
    repoPath: string;
    targetBranch: string;
    branches: { subAgentId: string; headSha: string }[];
    requestId: string;
  }): Promise<WorkspaceMergeAnswer>;
}

/** What one merge call did with each branch. */
export type WorkspaceMergeOutcome =
  'merged' | 'conflict' | 'uncommitted' | 'missing' | 'failed' | 'skipped';

/** The answer of a merge call: what happened to the target, and one result per branch. */
export interface WorkspaceMergeAnswer {
  target: 'updated' | 'unchanged' | 'busy';
  headSha: string;
  results: {
    subAgentId: string;
    outcome: WorkspaceMergeOutcome;
    conflictFiles: string[];
    truncated: boolean;
  }[];
}

/** The VM refused to make a sub-agent's folder; `code` is the Computer RPC refusal code. */
export class WorkspaceRefused extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`workspace refused: ${code}`);
    this.name = 'WorkspaceRefused';
    this.code = code;
  }
}

/** One line for the parent: where the work is, whether it was kept and, for a worktree, its branch. */
export function workspaceNote(w: { path: string; branch?: string; kept: boolean }): string {
  if (!w.kept) return `Workspace ${w.path}: unchanged, removed.`;
  return `Workspace ${w.path}: changed; kept${w.branch === undefined ? '.' : ` on branch ${w.branch}.`}`;
}

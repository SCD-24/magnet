export interface WorkspaceClient {
  prepare(req: {
    userId: string;
    agentId: string;
    subAgentId: string;
    repoPath?: string;
    baseRef: string;
    requestId: string;
  }): Promise<{ path: string; kind: 'worktree' | 'folder'; branch: string; baseSha: string }>;
  finish(req: {
    userId: string;
    agentId: string;
    subAgentId: string;
    repoPath?: string;
    baseSha: string;
  }): Promise<{ kept: boolean; headSha: string }>;
  merge?(req: {
    userId: string;
    agentId: string;
    repoPath: string;
    targetBranch: string;
    branches: { subAgentId: string; headSha: string }[];
    requestId: string;
  }): Promise<WorkspaceMergeAnswer>;
}

export type WorkspaceMergeOutcome =
  'merged' | 'conflict' | 'uncommitted' | 'missing' | 'failed' | 'skipped';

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

export class WorkspaceRefused extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`workspace refused: ${code}`);
    this.name = 'WorkspaceRefused';
    this.code = code;
  }
}

export function workspaceNote(w: { path: string; branch?: string; kept: boolean }): string {
  if (!w.kept) return `Workspace ${w.path}: unchanged, removed.`;
  return `Workspace ${w.path}: changed; kept${w.branch === undefined ? '.' : ` on branch ${w.branch}.`}`;
}

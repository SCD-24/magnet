/**
 * The VM operations that give a sub-agent its own working folder. Nothing implements them yet, so
 * the runtime runs without a client and refuses a spawn that asks for isolation.
 */
export interface WorkspaceClient {
  /** Create the folder for a sub-agent; throws when the VM cannot. */
  prepare(req: {
    userId: string;
    agentId: string;
    subAgentId: string;
  }): Promise<{ path: string; kind: 'git_worktree' | 'folder' }>;
  /** Report whether the folder changed; the VM removes it when it did not. */
  finish(req: {
    userId: string;
    agentId: string;
    path: string;
    kind: 'git_worktree' | 'folder';
  }): Promise<{ changed: boolean; removed: boolean }>;
}

/** The kind of a workspace from its path: a git worktree lives under the repository's .git folder. */
export function workspaceKind(path: string): 'git_worktree' | 'folder' {
  return path.includes('/.git/') ? 'git_worktree' : 'folder';
}

/** One line for the parent: where the work is and whether it changed. */
export function workspaceNote(w: { path: string; changed: boolean; removed: boolean }): string {
  if (w.removed) return `Workspace ${w.path}: unchanged, removed.`;
  return `Workspace ${w.path}: ${w.changed ? 'changed' : 'unchanged'}; kept for you to merge.`;
}

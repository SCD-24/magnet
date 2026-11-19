import { withUserContext } from '@magnet/db';
import { effectiveIsolation } from '@magnet/runtime-contracts';
import type {
  PrepareSubAgentWorkspaceInput,
  PrepareSubAgentWorkspaceResult,
  SpawnToolInput,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { WorkspaceRefused } from './sub-agent-workspace.js';
import type { WorkspaceClient } from './sub-agent-workspace.js';

/** The base of a folder that is not a worktree of a plan's branch. */
const HEAD = 'HEAD';

const NO_PLAN_BRANCH =
  'isolation: the plan has no branch yet; create the branch, record it with a plan update, then spawn again';

const BAD_PLAN_BRANCH =
  "plan_task: the plan's branch is not a usable branch name; record a plain branch name on the plan first";

const UNKNOWN = 'workspace: unknown sub-agent';
const ENDED = 'workspace: the sub-agent ended before its folder was ready';
const NOT_MADE = 'workspace: the working folder could not be made';
const NOT_AVAILABLE = 'workspace: not available';

/** The fixed text of each VM refusal code; any other code is NOT_MADE. Never the VM's message. */
const REFUSAL_TEXT: Readonly<Record<string, string>> = {
  workspace_no_git: 'workspace: the repo is not a git repository',
  workspace_git_failed:
    'workspace: git could not make the worktree; check that the base branch exists',
  vm_image_outdated: 'workspace: restart the computer to update it, then spawn again',
};

// Whitespace, a control character, "..", "~", "^", ":", "?", "*", "[" or a backslash.
const BRANCH_FORBIDDEN = /[\s\p{Cc}~^:?*[\\]|\.\./u;

const SELECT_PLAN_BRANCH = 'SELECT branch FROM runtime.plan WHERE id = $1';

const SELECT_SUB_AGENT = `SELECT id, agent_id, isolation, workspace_state, workspace_path, workspace_kind,
    workspace_branch, workspace_repo, plan_id, plan_task_id
  FROM runtime.sub_agent WHERE id = $1`;

const MARK_READY = `UPDATE runtime.sub_agent SET workspace_path = $2, workspace_kind = $3,
    workspace_branch = $4, workspace_base_sha = $5, workspace_state = 'ready'
  WHERE id = $1 AND workspace_state = 'pending' RETURNING id`;

const MARK_FAILED = `UPDATE runtime.sub_agent SET workspace_state = 'failed'
  WHERE id = $1 AND workspace_state = 'pending'`;

/** The sub-agent row as the activity reads it. */
interface SubAgentRow {
  id: string;
  agent_id: string;
  isolation: string;
  workspace_state: string | null;
  workspace_path: string | null;
  workspace_kind: string | null;
  workspace_branch: string | null;
  workspace_repo: string | null;
  plan_id: string | null;
  plan_task_id: string | null;
}

/** A made folder, as its line in the child's first text names it. */
interface Folder {
  path: string;
  kind: string;
  repo: string | null;
  branch: string | null;
}

/** Dependencies of the prepareSubAgentWorkspace activity. */
export interface WorkspacePrepareDeps {
  pool: pg.Pool;
  /** The VM's workspace operations; without them every folder is refused. */
  workspaces?: WorkspaceClient;
  /** Receives `sub_agent.workspace_refused` warnings with the refusal code. */
  logger?: { warn(obj: object, msg: string): void };
}

const failed = (error: string): PrepareSubAgentWorkspaceResult => ({ status: 'failed', error });

const usableBranch = (branch: string): boolean =>
  !BRANCH_FORBIDDEN.test(branch) && !branch.startsWith('-') && !branch.startsWith('/');

/** The base of a worktree for a plan task: the plan's branch, or why there is none to use. */
async function planBase(c: pg.PoolClient, planId: string): Promise<{ baseRef: string } | string> {
  const res = await c.query<{ branch: string | null }>(SELECT_PLAN_BRANCH, [planId]);
  const branch = res.rows[0]?.branch ?? null;
  if (branch === null || branch === '') return NO_PLAN_BRANCH;
  if (!usableBranch(branch)) return BAD_PLAN_BRANCH;
  return { baseRef: `refs/heads/${branch}` };
}

/** A worktree for a plan task starts from the plan's branch; any other folder from HEAD. */
function baseFor(
  c: pg.PoolClient,
  repo: string | null,
  planId: string | null,
): Promise<{ baseRef: string } | string> {
  if (repo === null || planId === null) return Promise.resolve({ baseRef: HEAD });
  return planBase(c, planId);
}

/**
 * The ref a spawn's folder starts from, or why it cannot be made; read before any VM call. A
 * spawn without a folder of its own, or with one that is not a worktree for a plan task, starts
 * from HEAD; a worktree for a plan task (`repo` and `plan_task`) from the plan's branch.
 * @param c - a client in the user's context.
 * @param call - the spawn's `repo`, `isolation` and `plan_task`.
 * @returns the base ref, or the refusal text.
 */
export function workspaceBase(
  c: pg.PoolClient,
  call: Pick<SpawnToolInput, 'repo' | 'isolation' | 'plan_task'>,
): Promise<{ baseRef: string } | string> {
  if (effectiveIsolation(call) !== 'workspace') return Promise.resolve({ baseRef: HEAD });
  return baseFor(c, call.repo ?? null, call.plan_task?.plan ?? null);
}

/**
 * The child's first text with the line naming its folder. Written by the runtime, so it follows
 * the framed brief, outside its untrusted envelope.
 */
function briefWith(brief: string, f: Folder): string {
  const worktree = f.kind === 'worktree';
  const of = worktree ? `, a git worktree of ${f.repo ?? ''} on branch ${f.branch ?? ''}` : '';
  const commit = worktree
    ? ' Commit your work on that branch. Do not push it, do not switch branches and do not detach HEAD.'
    : '';
  return (
    `${brief}\n\nYour own working folder is ${f.path}${of}. Run every command with cwd inside it` +
    ` and write files only inside it: calls that start elsewhere are refused.${commit}` +
    ' Starting programs, installing packages and desktop input are not available in a working' +
    ' folder, and a sub-agent you spawn needs a folder of its own.'
  );
}

function ready(input: PrepareSubAgentWorkspaceInput, f: Folder): PrepareSubAgentWorkspaceResult {
  const childInput = { ...input.childInput, userText: briefWith(input.childInput.userText, f) };
  return { status: 'ready', childInput };
}

/** The row and the base of its folder, read in one user transaction. */
function readRow(
  deps: WorkspacePrepareDeps,
  input: PrepareSubAgentWorkspaceInput,
): Promise<{ row: SubAgentRow; base: { baseRef: string } | string } | undefined> {
  return withUserContext(deps.pool, input.userId, async (c) => {
    const row = (await c.query<SubAgentRow>(SELECT_SUB_AGENT, [input.subAgentId])).rows[0];
    if (row === undefined) return undefined;
    const planId = row.plan_task_id === null ? null : row.plan_id;
    return { row, base: await baseFor(c, row.workspace_repo, planId) };
  });
}

/** Mark a still-pending folder failed; nothing else changes. */
async function markFailed(deps: WorkspacePrepareDeps, input: PrepareSubAgentWorkspaceInput) {
  await withUserContext(deps.pool, input.userId, (c) => c.query(MARK_FAILED, [input.subAgentId]));
}

/** Ask the VM for the folder; a refusal marks it failed, any other error is rethrown. */
async function makeFolder(
  deps: WorkspacePrepareDeps & { workspaces: WorkspaceClient },
  input: PrepareSubAgentWorkspaceInput,
  row: SubAgentRow,
  baseRef: string,
): Promise<Awaited<ReturnType<WorkspaceClient['prepare']>> | string> {
  const { userId, parentAgentId: agentId, subAgentId, requestId } = input;
  const repo = row.workspace_repo === null ? {} : { repoPath: row.workspace_repo };
  try {
    return await deps.workspaces.prepare({
      userId,
      agentId,
      subAgentId,
      ...repo,
      baseRef,
      requestId,
    });
  } catch (error) {
    if (!(error instanceof WorkspaceRefused)) throw error;
    deps.logger?.warn({ event: 'sub_agent.workspace_refused', code: error.code }, 'folder refused');
    await markFailed(deps, input);
    return REFUSAL_TEXT[error.code] ?? NOT_MADE;
  }
}

/** Record the made folder on a still-pending row; false when the sub-agent ended meanwhile. */
async function markReady(
  deps: WorkspacePrepareDeps,
  input: PrepareSubAgentWorkspaceInput,
  made: { path: string; kind: string; branch: string; baseSha: string },
): Promise<boolean> {
  const { path, kind, branch, baseSha } = made;
  const params = [input.subAgentId, path, kind, branch === '' ? null : branch];
  const res = await withUserContext(deps.pool, input.userId, (c) =>
    c.query(MARK_READY, [...params, baseSha === '' ? null : baseSha]),
  );
  return res.rows.length === 1;
}

/** A folder already recorded, or why the row cannot have one made now; undefined to make it. */
function settled(
  row: SubAgentRow | undefined,
  input: PrepareSubAgentWorkspaceInput,
): PrepareSubAgentWorkspaceResult | undefined {
  if (row === undefined || row.agent_id !== input.parentAgentId) return failed(UNKNOWN);
  if (row.isolation !== 'workspace') return failed(UNKNOWN);
  if (row.workspace_state === 'ready' && row.workspace_path !== null) {
    const f = { path: row.workspace_path, kind: row.workspace_kind ?? 'folder' };
    return ready(input, { ...f, repo: row.workspace_repo, branch: row.workspace_branch });
  }
  if (row.workspace_state !== 'pending') {
    return failed(row.workspace_state === 'failed' ? NOT_MADE : ENDED);
  }
  return undefined;
}

/**
 * Build the prepareSubAgentWorkspace activity: make the folder of a sub-agent whose row is still
 * 'pending' (idempotent on the spawn's request id), record it 'ready' and return the child's input
 * with the line naming its folder after the framed brief. A row already 'ready' returns that input
 * again. A VM refusal marks the folder 'failed' and answers a fixed text per refusal code; a row
 * that ended while the VM worked answers failed, so no child is started. Any other error is
 * thrown, so Temporal retries.
 * @param deps - pool, workspace client and logger.
 */
export function prepareSubAgentWorkspace(
  deps: WorkspacePrepareDeps,
): (input: PrepareSubAgentWorkspaceInput) => Promise<PrepareSubAgentWorkspaceResult> {
  return async (input) => {
    const { workspaces } = deps;
    if (workspaces === undefined) return failed(NOT_AVAILABLE);
    const read = await readRow(deps, input);
    const done = settled(read?.row, input);
    if (done !== undefined || read === undefined) return done ?? failed(UNKNOWN);
    if (typeof read.base === 'string') {
      await markFailed(deps, input);
      return failed(read.base);
    }
    const made = await makeFolder({ ...deps, workspaces }, input, read.row, read.base.baseRef);
    if (typeof made === 'string') return failed(made);
    if (!(await markReady(deps, input, made))) return failed(ENDED);
    const { path, kind } = made;
    const branch = made.branch === '' ? null : made.branch;
    return ready(input, { path, kind, repo: read.row.workspace_repo, branch });
  };
}

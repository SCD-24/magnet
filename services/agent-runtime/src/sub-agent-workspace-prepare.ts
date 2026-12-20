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

const HEAD = 'HEAD';

const NO_PLAN_BRANCH =
  'isolation: the plan has no branch yet; create the branch, record it with a plan update, then spawn again';

const BAD_PLAN_BRANCH =
  "plan_task: the plan's branch is not a usable branch name; record a plain branch name on the plan first";

const UNKNOWN = 'workspace: unknown sub-agent';
const ENDED = 'workspace: the sub-agent ended before its folder was ready';
const NOT_MADE = 'workspace: the working folder could not be made';
const NOT_AVAILABLE = 'workspace: not available';

const REFUSAL_TEXT: Readonly<Record<string, string>> = {
  workspace_no_git: 'workspace: the repo is not a git repository',
  workspace_git_failed:
    'workspace: git could not make the worktree; check that the base branch exists',
  vm_image_outdated: 'workspace: restart the computer to update it, then spawn again',
};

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

interface Folder {
  path: string;
  kind: string;
  repo: string | null;
  branch: string | null;
}

export interface WorkspacePrepareDeps {
  pool: pg.Pool;
  workspaces?: WorkspaceClient;
  logger?: { warn(obj: object, msg: string): void };
}

const failed = (error: string): PrepareSubAgentWorkspaceResult => ({ status: 'failed', error });

const usableBranch = (branch: string): boolean =>
  !BRANCH_FORBIDDEN.test(branch) && !branch.startsWith('-') && !branch.startsWith('/');

async function planBase(c: pg.PoolClient, planId: string): Promise<{ baseRef: string } | string> {
  const res = await c.query<{ branch: string | null }>(SELECT_PLAN_BRANCH, [planId]);
  const branch = res.rows[0]?.branch ?? null;
  if (branch === null || branch === '') return NO_PLAN_BRANCH;
  if (!usableBranch(branch)) return BAD_PLAN_BRANCH;
  return { baseRef: `refs/heads/${branch}` };
}

function baseFor(
  c: pg.PoolClient,
  repo: string | null,
  planId: string | null,
): Promise<{ baseRef: string } | string> {
  if (repo === null || planId === null) return Promise.resolve({ baseRef: HEAD });
  return planBase(c, planId);
}

export function workspaceBase(
  c: pg.PoolClient,
  call: Pick<SpawnToolInput, 'repo' | 'isolation' | 'plan_task'>,
): Promise<{ baseRef: string } | string> {
  if (effectiveIsolation(call) !== 'workspace') return Promise.resolve({ baseRef: HEAD });
  return baseFor(c, call.repo ?? null, call.plan_task?.plan ?? null);
}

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

async function markFailed(deps: WorkspacePrepareDeps, input: PrepareSubAgentWorkspaceInput) {
  await withUserContext(deps.pool, input.userId, (c) => c.query(MARK_FAILED, [input.subAgentId]));
}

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

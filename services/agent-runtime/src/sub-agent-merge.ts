import { createHash } from 'node:crypto';
import { withUserContext } from '@magnet/db';
import { isSpawnRepo } from '@magnet/runtime-contracts';
import type {
  MergeSubAgentWorkspacesInput,
  MergeSubAgentWorkspacesResult,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { WorkspaceRefused } from './sub-agent-workspace.js';
import type { WorkspaceClient, WorkspaceMergeAnswer } from './sub-agent-workspace.js';

/** Hex characters of the sha256 a merge request id keeps. */
const REQUEST_ID_HEX = 40;
/** Characters a plan branch or a conflict file name keeps in a line. */
const NAME_MAX_CHARS = 200;
/** Conflict file names listed in one line. */
const NAMES_MAX = 20;
// The characters a cleaned name keeps; every other one becomes '?'.
const NAME_CHAR = /^[A-Za-z0-9._/@+-]$/;
const REPLACED = '?';

const MERGE_DRIVER_CODE = 'workspace_refused';
const TAKE_OVER =
  'Spawn the task again, or block and start the task to take it over and merge it yourself.';
const NO_FILES = 'files git did not name';

const NOTHING: MergeSubAgentWorkspacesResult = { notes: [], extra: '' };

/** A task row: no parent sub-agent, or one that builds another plan task (never a helper row). */
const taskRow = (s: string): string => `(${s}.parent_sub_agent_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM runtime.sub_agent h WHERE h.id = ${s}.parent_sub_agent_id
      AND h.plan_id = ${s}.plan_id AND h.plan_task_id = ${s}.plan_task_id))`;

const SELECT_ROUND_PLANS = `SELECT DISTINCT plan_id FROM runtime.sub_agent
  WHERE id = ANY($1::text[]) AND parent_task_id = $2 AND agent_id = $3
    AND plan_id IS NOT NULL AND plan_task_id IS NOT NULL`;

const SELECT_CANDIDATES = `SELECT s.id, s.plan_id, s.workspace_repo, s.workspace_branch,
    s.workspace_path, s.workspace_head_sha, s.created_at, p.branch AS plan_branch, t.wave, t.position
  FROM runtime.sub_agent s
  JOIN runtime.plan p ON p.id = s.plan_id
  JOIN runtime.plan_task t ON t.plan_id = s.plan_id AND t.id = s.plan_task_id
  WHERE s.plan_id = ANY($1::text[]) AND s.agent_id = $2 AND p.agent_id = $2
    AND s.status = 'completed' AND s.review_id IS NULL AND s.isolation = 'workspace'
    AND s.workspace_kind = 'worktree' AND s.workspace_state = 'kept'
    AND p.status = 'open' AND p.branch IS NOT NULL AND ${taskRow('s')}
    AND NOT EXISTS (SELECT 1 FROM runtime.sub_agent n
      WHERE n.plan_id = s.plan_id AND n.plan_task_id = s.plan_task_id AND n.review_id IS NULL
        AND (n.created_at, n.id) > (s.created_at, s.id) AND ${taskRow('n')})`;

const MARK = `UPDATE runtime.sub_agent SET workspace_state = $2,
    workspace_head_sha = CASE WHEN $2 = 'merged'
      THEN coalesce(NULLIF($3, ''), workspace_head_sha) ELSE workspace_head_sha END
  WHERE id = $1 AND workspace_state = 'kept'`;

/** The row state each merge outcome stores; missing, failed and skipped stay 'kept'. */
const STATE_OF: Readonly<Record<string, string>> = {
  merged: 'merged',
  conflict: 'conflict',
  uncommitted: 'uncommitted',
};

/** Dependencies of the mergeSubAgentWorkspaces activity. */
export interface WorkspaceMergeDeps {
  pool: pg.Pool;
  /** The VM's workspace operations; without `merge` nothing is merged. */
  workspaces?: WorkspaceClient;
  /** Receives `sub_agent.merge_refused` warnings with the refusal code. */
  logger?: { warn(obj: object, msg: string): void };
}

/** A kept worktree branch that may be merged, as the activity reads it. */
interface Candidate {
  id: string;
  plan_id: string;
  workspace_repo: string | null;
  workspace_branch: string | null;
  workspace_path: string | null;
  workspace_head_sha: string | null;
  created_at: Date;
  plan_branch: string;
  wave: number;
  position: number;
}

/** The candidates of one plan and one repository, in merge order. */
interface Group {
  planId: string;
  repo: string;
  planBranch: string;
  rows: Candidate[];
}

/** What became of one group's merge call. */
type Tried =
  | { group: Group; kind: 'bad_repo' }
  | { group: Group; kind: 'refused'; code: string }
  | { group: Group; kind: 'answered'; answer: WorkspaceMergeAnswer };

/** The merge call and where its refusals are logged. */
interface Merger {
  merge: NonNullable<WorkspaceClient['merge']>;
  logger: WorkspaceMergeDeps['logger'];
}

/** A name an agent or a repository wrote, cut and with every unexpected character replaced. */
function cleaned(text: string): string {
  const chars = Array.from(text).slice(0, NAME_MAX_CHARS);
  return chars.map((ch) => (NAME_CHAR.test(ch) ? ch : REPLACED)).join('');
}

/** At most NAMES_MAX cleaned names, then ', and more' when there were more. */
function listed(names: string[], truncated: boolean): string {
  if (names.length === 0) return NO_FILES;
  const shown = names.slice(0, NAMES_MAX).map(cleaned).join(', ');
  return names.length > NAMES_MAX || truncated ? `${shown}, and more` : shown;
}

/** The request id of a group: made from what is merged, never from the group's position. */
function mergeRequestId(requestId: string, planId: string, repo: string): string {
  const hex = createHash('sha256').update(`${requestId}\n${planId}\n${repo}`).digest('hex');
  return `m-${hex.slice(0, REQUEST_ID_HEX)}`;
}

const branchOf = (row: Candidate): string => row.workspace_branch ?? `sub/${row.id.toLowerCase()}`;
const pathOf = (row: Candidate): string =>
  row.workspace_path ?? `~/.sub-agents/${row.id.toLowerCase()}`;
const gitFailed = (row: Candidate): string =>
  `Not merged: git could not merge branch ${branchOf(row)}; it is kept.`;

/** The candidates of the round's plans, read in one user transaction; none without a plan. */
function readCandidates(pool: pg.Pool, input: MergeSubAgentWorkspacesInput): Promise<Candidate[]> {
  return withUserContext(pool, input.userId, async (c) => {
    const round = [input.subAgentIds, input.taskId, input.parentAgentId];
    const plans = (await c.query<{ plan_id: string }>(SELECT_ROUND_PLANS, round)).rows;
    if (plans.length === 0) return [];
    const ids = plans.map((p) => p.plan_id);
    return (await c.query<Candidate>(SELECT_CANDIDATES, [ids, input.parentAgentId])).rows;
  });
}

/** Merge order inside a group: wave, position, creation, then id. */
function byTaskOrder(a: Candidate, b: Candidate): number {
  if (a.wave !== b.wave) return a.wave - b.wave;
  if (a.position !== b.position) return a.position - b.position;
  const at = a.created_at.getTime() - b.created_at.getTime();
  return at !== 0 ? at : a.id.localeCompare(b.id);
}

/** The candidates grouped by plan and repository, each group in merge order. */
function groupsOf(rows: Candidate[]): Group[] {
  const groups = new Map<string, Group>();
  for (const row of [...rows].sort(byTaskOrder)) {
    const repo = row.workspace_repo ?? '';
    const key = `${row.plan_id}\n${repo}`;
    const group = groups.get(key);
    if (group !== undefined) group.rows.push(row);
    else groups.set(key, { planId: row.plan_id, repo, planBranch: row.plan_branch, rows: [row] });
  }
  return [...groups.values()];
}

/** One merge call for a group; a repo that fails the repo rule is never sent. */
async function tryGroup(
  merger: Merger,
  input: MergeSubAgentWorkspacesInput,
  group: Group,
): Promise<Tried> {
  if (!isSpawnRepo(group.repo)) return { group, kind: 'bad_repo' };
  const branches = group.rows.map((r) => ({
    subAgentId: r.id,
    headSha: r.workspace_head_sha ?? '',
  }));
  try {
    const answer = await merger.merge({
      ...{ userId: input.userId, agentId: input.parentAgentId, repoPath: group.repo },
      ...{ targetBranch: group.planBranch, branches },
      requestId: mergeRequestId(input.requestId, group.planId, group.repo),
    });
    return { group, kind: 'answered', answer };
  } catch (error) {
    if (!(error instanceof WorkspaceRefused)) throw error;
    merger.logger?.warn({ event: 'sub_agent.merge_refused', code: error.code }, 'merge refused');
    return { group, kind: 'refused', code: error.code };
  }
}

/** The result of `row` in an answer that moved or kept the target, if the VM named it. */
function resultOf(
  tried: Tried,
  row: Candidate,
): WorkspaceMergeAnswer['results'][number] | undefined {
  if (tried.kind !== 'answered' || tried.answer.target === 'busy') return undefined;
  return tried.answer.results.find((r) => r.subAgentId === row.id);
}

/** Store each merged, conflicting or uncommitted branch on a row that is still 'kept'. */
async function record(pool: pg.Pool, userId: string, tried: Tried[]): Promise<void> {
  const marks: unknown[][] = [];
  for (const t of tried) {
    for (const row of t.group.rows) {
      const state = STATE_OF[resultOf(t, row)?.outcome ?? ''];
      const head = t.kind === 'answered' ? t.answer.headSha : '';
      if (state !== undefined) marks.push([row.id, state, head]);
    }
  }
  if (marks.length === 0) return;
  await withUserContext(pool, userId, async (c) => {
    for (const params of marks) await c.query(MARK, params);
  });
}

/** The line of a group the VM refused; nothing was merged and no row changed. */
function refusedLine(code: string): string {
  if (code === MERGE_DRIVER_CODE) {
    return "Not merged: the repository's git config names a merge driver or a filter that magnet does not run; the branches are kept. Merge them yourself.";
  }
  return `Not merged: the computer could not merge now (${code}); the branches are kept.`;
}

/** The line of a branch the VM answered for. */
function answeredLine(tried: Tried & { kind: 'answered' }, row: Candidate): string {
  const plan = cleaned(tried.group.planBranch);
  if (tried.answer.target === 'busy') {
    return `Not merged yet: ${tried.group.repo} has uncommitted changes on ${plan}. Commit them; the branch ${branchOf(row)} is merged after your next round of sub-agents, or take the task over.`;
  }
  const res = resultOf(tried, row);
  if (res?.outcome === 'merged') {
    return `Merged: branch ${branchOf(row)} is now part of ${plan}; its folder and branch were removed.`;
  }
  if (res?.outcome === 'conflict') {
    const files = listed(res.conflictFiles, res.truncated);
    return `Not merged: branch ${branchOf(row)} conflicts with ${plan} in ${files}. The branch and the folder ${pathOf(row)} are kept. ${TAKE_OVER}`;
  }
  if (res?.outcome === 'uncommitted') {
    return `Not merged: the folder ${pathOf(row)} holds uncommitted changes or is not on its own branch (a detached HEAD); nothing was deleted. ${TAKE_OVER}`;
  }
  return gitFailed(row);
}

/** The fixed line for one candidate. */
function lineOf(tried: Tried, row: Candidate): string {
  if (tried.kind === 'bad_repo') return gitFailed(row);
  if (tried.kind === 'refused') return refusedLine(tried.code);
  return answeredLine(tried, row);
}

/** Lines for the round's sub-agents; `extra` names earlier rounds' branches merged now. */
function resultFor(
  input: MergeSubAgentWorkspacesInput,
  tried: Tried[],
): MergeSubAgentWorkspacesResult {
  const round = new Set(input.subAgentIds);
  const notes: MergeSubAgentWorkspacesResult['notes'] = [];
  const earlier: string[] = [];
  for (const t of tried) {
    for (const row of t.group.rows) {
      if (round.has(row.id)) notes.push({ subAgentId: row.id, note: lineOf(t, row) });
      else if (resultOf(t, row)?.outcome === 'merged') earlier.push(branchOf(row));
    }
  }
  const extra =
    earlier.length === 0 ? '' : `Also merged now, from earlier rounds: ${listed(earlier, false)}.`;
  return { notes, extra };
}

/**
 * Build the mergeSubAgentWorkspaces activity. It finds the plans of the round (the input's
 * sub-agents of the parent's task that build a plan task) and merges every kept worktree branch of
 * a completed task sub-agent of those plans that no newer task row replaced into the plan's branch,
 * one MergeSubAgentWorkspaces call per plan and repository in task order (wave, position,
 * creation). Each result is stored on a row still 'kept'; a busy target changes no row. It returns
 * a fixed line per sub-agent of the round. A refusal gives a fixed line and changes no row; any
 * other error is thrown, so Temporal retries. It deletes nothing itself.
 * @param deps - pool, workspace client and logger.
 */
export function mergeSubAgentWorkspaces(
  deps: WorkspaceMergeDeps,
): (input: MergeSubAgentWorkspacesInput) => Promise<MergeSubAgentWorkspacesResult> {
  return async (input) => {
    const { workspaces } = deps;
    const merge = workspaces?.merge;
    if (workspaces === undefined || merge === undefined) return NOTHING;
    const rows = await readCandidates(deps.pool, input);
    if (rows.length === 0) return NOTHING;
    const merger = { merge: merge.bind(workspaces), logger: deps.logger };
    const tried: Tried[] = [];
    for (const group of groupsOf(rows)) tried.push(await tryGroup(merger, input, group));
    await record(deps.pool, input.userId, tried);
    return resultFor(input, tried);
  };
}

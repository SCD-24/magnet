/**
 * The p_args of one plan function call, from the validated tool input and trusted step state.
 * Pure: no I/O. The repository the model names becomes the key the plan is filed under, and the
 * facts only the worker knows (the note kind, whether a pull-request tool is offered) are added.
 */
import { isRepoPath, repoKey } from '@magnet/api-contract/plan';

/** Tool error of a repo or remote that is neither a remote URL nor a `~/` path. */
export const BAD_REPO_TEXT = 'invalid: repo must be a remote URL or a path under ~/';
/** Tool error of a repo_path that is not a `~/` path. */
export const BAD_REPO_PATH_TEXT =
  'invalid: repo_path must be a `~/` path of a folder in your computer';
/** Tool error of a repo_standards object over MAX_REPO_STANDARDS_BYTES. */
export const BAD_REPO_STANDARDS_TEXT = 'invalid: repo_standards is over 16000 bytes';
/** The most bytes of JSON the worker passes on as repo_standards; the store validates the rest. */
const MAX_REPO_STANDARDS_BYTES = 16_000;
/** The actions whose `repo_path`, when present, names a folder in the agent's computer. */
const REPO_PATH_ACTIONS: ReadonlySet<string> = new Set(['verify', 'checks', 'ship']);
/** The role of a connector tool that opens a pull request. */
const OPEN_PR_ROLE = 'open_pr';
/** The input field that names the repository, per action. */
const REPO_FIELD: Readonly<Record<string, string>> = {
  create: 'repo',
  map: 'repo',
  show: 'repo',
  update: 'remote',
};

/** What the args need from the step. */
export interface PlanArgsScope {
  /** The calling agent: a `~/` path is keyed to it. */
  agentId: string;
  /** The tools offered on this step. */
  tools?: readonly { toolId: string; action: string; devRole?: string | undefined }[] | undefined;
}

/** The p_args of a call, or the tool error that refuses it. */
export type PlanArgs = { ok: true; args: Record<string, unknown> } | { ok: false; text: string };

/** True when the step offers a tool whose role is to open a pull request. */
function hasPrTool(scope: PlanArgsScope): boolean {
  return (scope.tools ?? []).some((t) => t.devRole === OPEN_PR_ROLE);
}

/** Replace the repository field by repo_key and repo_label; `remote` itself stays for update. */
function withRepoKey(action: string, args: Record<string, unknown>, agentId: string): PlanArgs {
  const field = REPO_FIELD[action];
  if (field === undefined || !Object.hasOwn(args, field)) return { ok: true, args };
  const raw = args[field];
  const key = typeof raw === 'string' ? repoKey(raw, agentId) : undefined;
  if (key === undefined) return { ok: false, text: BAD_REPO_TEXT };
  const rest = { ...args };
  if (field === 'repo') delete rest['repo'];
  return { ok: true, args: { ...rest, repo_key: key.key, repo_label: key.label } };
}

/** Add what only the worker knows to the args of one action. */
function withStepFacts(
  action: string,
  args: Record<string, unknown>,
  scope: PlanArgsScope,
): Record<string, unknown> {
  if (action === 'note') return { ...args, kind: 'note' };
  if (action === 'decision') {
    const { kind, ...rest } = args;
    return { ...rest, kind: 'decision', decision_kind: kind };
  }
  if (action === 'ship') return { ...args, has_pr_tool: hasPrTool(scope) };
  return args;
}

/**
 * The p_args of one plan function call.
 * @param action - the plan action.
 * @param input - the model input, already validated against the action schema.
 * @param scope - the calling agent and the step's tools.
 * @returns the args, or the tool error of a repo that is not a remote URL or a `~/` path, or of
 *   a repo_path that is not a `~/` path.
 */
export function planArgs(
  action: string,
  input: Record<string, unknown>,
  scope: PlanArgsScope,
): PlanArgs {
  if (REPO_PATH_ACTIONS.has(action) && Object.hasOwn(input, 'repo_path')) {
    if (!isRepoPath(input['repo_path'])) return { ok: false, text: BAD_REPO_PATH_TEXT };
  }
  if (action === 'update' && Object.hasOwn(input, 'repo_standards')) {
    const size = Buffer.byteLength(JSON.stringify(input['repo_standards']) ?? '');
    if (size > MAX_REPO_STANDARDS_BYTES) return { ok: false, text: BAD_REPO_STANDARDS_TEXT };
  }
  const keyed = withRepoKey(action, input, scope.agentId);
  if (!keyed.ok) return keyed;
  return { ok: true, args: withStepFacts(action, keyed.args, scope) };
}

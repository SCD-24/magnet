import { isRepoPath, repoKey } from '@magnet/api-contract/plan';

export const BAD_REPO_TEXT = 'invalid: repo must be a remote URL or a path under ~/';
export const BAD_REPO_PATH_TEXT =
  'invalid: repo_path must be a `~/` path of a folder in your computer';
export const BAD_REPO_STANDARDS_TEXT = 'invalid: repo_standards is over 16000 bytes';
const MAX_REPO_STANDARDS_BYTES = 16_000;
const REPO_PATH_ACTIONS: ReadonlySet<string> = new Set(['verify', 'checks', 'ship']);
const OPEN_PR_ROLE = 'open_pr';
const REPO_FIELD: Readonly<Record<string, string>> = {
  create: 'repo',
  map: 'repo',
  show: 'repo',
  update: 'remote',
};

export interface PlanArgsScope {
  agentId: string;
  tools?: readonly { toolId: string; action: string; devRole?: string | undefined }[] | undefined;
}

export type PlanArgs = { ok: true; args: Record<string, unknown> } | { ok: false; text: string };

function hasPrTool(scope: PlanArgsScope): boolean {
  return (scope.tools ?? []).some((t) => t.devRole === OPEN_PR_ROLE);
}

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

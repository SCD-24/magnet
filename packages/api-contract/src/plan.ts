export * from './plan-after-pr.js';
export * from './plan-checks.js';
export * from './plan-gate.js';

export const PLAN_TOOL_ID = 'plan';
export const PLAN_TOOL_VERSION = 1;
export const PLAN_DESTINATION = 'internal:plan';

export type PlanActionRisk = 'read' | 'write-reversible';
export type PlanSubAgentAccess = 'no' | 'own_plan' | 'own_task' | 'read_only' | 'reviewer';

export interface PlanAction {
  readonly name: string;
  readonly risk: PlanActionRisk;
  readonly lead: boolean;
  readonly subAgent: PlanSubAgentAccess;
  readonly on: boolean;
}

export const PLAN_ACTIONS: readonly PlanAction[] = [
  { name: 'create', risk: 'write-reversible', lead: true, subAgent: 'no', on: true },
  { name: 'show', risk: 'read', lead: true, subAgent: 'own_plan', on: true },
  { name: 'update', risk: 'write-reversible', lead: true, subAgent: 'no', on: true },
  { name: 'task', risk: 'write-reversible', lead: true, subAgent: 'own_task', on: true },
  { name: 'verify', risk: 'write-reversible', lead: true, subAgent: 'no', on: true },
  { name: 'review', risk: 'write-reversible', lead: true, subAgent: 'no', on: true },
  { name: 'record_review', risk: 'write-reversible', lead: false, subAgent: 'reviewer', on: true },
  { name: 'finding', risk: 'write-reversible', lead: true, subAgent: 'no', on: true },
  { name: 'map', risk: 'write-reversible', lead: true, subAgent: 'read_only', on: true },
  { name: 'checks', risk: 'write-reversible', lead: true, subAgent: 'no', on: true },
  { name: 'ship', risk: 'write-reversible', lead: true, subAgent: 'no', on: true },
  { name: 'state', risk: 'write-reversible', lead: true, subAgent: 'no', on: true },
  { name: 'note', risk: 'write-reversible', lead: true, subAgent: 'own_plan', on: true },
  { name: 'decision', risk: 'write-reversible', lead: true, subAgent: 'own_plan', on: true },
];

export const PLAN_ACTION_NAMES: readonly string[] = PLAN_ACTIONS.map((action) => action.name);
export const PLAN_LEAD_ONLY_ACTIONS: readonly string[] = PLAN_ACTIONS.filter(
  (action) => action.lead && action.subAgent === 'no',
).map((action) => action.name);

export function planAction(name: string): PlanAction | undefined {
  return PLAN_ACTIONS.find((action) => action.name === name);
}

export const PLAN_UNAVAILABLE_TEXT =
  'unavailable: this plan action is not turned on yet; nothing ran';

export const PLAN_MAX_TASKS = 40;
export const PLAN_MAX_WAVES = 8;
export const PLAN_MAX_FINDINGS = 200;
export const PLAN_MAX_NOTES = 100;
export const PLAN_MAX_OPEN_PLANS = 20;
export const PLAN_MAX_REPO_MAPS = 50;
export const PLAN_MAX_CHECKS_PER_VERIFY = 50;
export const PLAN_MAX_IDS = 40;
export const PLAN_TEXT_MAX = 4000;
export const PLAN_MAX_REVIEWS = 20;
export const PLAN_REVIEW_SUMMARY_MAX = 4000;
export const PLAN_BRIEF_MAX = 8000;
export const PLAN_TITLE_MAX = 200;
export const PLAN_CONTEXT_MAX = 2000;
export const PLAN_COMMAND_MAX = 1000;
export const PLAN_PATH_MAX = 300;
export const PLAN_FILES_MAX = 100;
export const PLAN_REF_MAX = 200;
export const PLAN_REPO_MAX = 500;
export const PLAN_MAP_MAX_CHARS = 65536;
export const PLAN_ATTEMPTS_BEFORE_ESCALATION = 3;

export const PLAN_ID_PATTERN = '^[0-7][0-9A-HJKMNP-TV-Z]{25}$';
export const PLAN_TASK_ID_PATTERN = '^[a-z0-9][a-z0-9-]{0,31}$';
export const PLAN_SHA_PATTERN = '^[0-9a-f]{40}$';

export const PLAN_STATUSES = [
  'open',
  'paused',
  'needs_user',
  'ready_to_ship',
  'shipped',
  'abandoned',
] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];
export const PLAN_TASK_STATUSES = ['open', 'started', 'blocked', 'done'] as const;
export type PlanTaskStatus = (typeof PLAN_TASK_STATUSES)[number];
export const PLAN_SHOW_VIEWS = ['summary', 'next', 'brief', 'findings', 'checks'] as const;
export type PlanShowView = (typeof PLAN_SHOW_VIEWS)[number];
export const PLAN_STATE_TARGETS = ['pause', 'resume', 'abandon', 'reopen', 'needs_user'] as const;
export type PlanStateTarget = (typeof PLAN_STATE_TARGETS)[number];
export const PLAN_TASK_OPS = ['start', 'block'] as const;
export type PlanTaskOp = (typeof PLAN_TASK_OPS)[number];
export const PLAN_DECISION_KINDS = [
  'scope',
  'design',
  'dependency',
  'test',
  'risk',
  'other',
] as const;
export type PlanDecisionKind = (typeof PLAN_DECISION_KINDS)[number];
export const PLAN_SHIP_MODES = ['pr', 'push-only', 'local'] as const;
export type PlanShipMode = (typeof PLAN_SHIP_MODES)[number];
export const PLAN_COMPLEXITIES = ['low', 'medium', 'high'] as const;
export type PlanComplexity = (typeof PLAN_COMPLEXITIES)[number];
export const PLAN_FINDING_SEVERITIES = ['blocking', 'major', 'minor'] as const;
export type PlanFindingSeverity = (typeof PLAN_FINDING_SEVERITIES)[number];
export const PLAN_REVIEW_VERDICTS = ['pass', 'changes_requested'] as const;
export type PlanReviewVerdict = (typeof PLAN_REVIEW_VERDICTS)[number];
export const PLAN_CHECK_TIERS = ['setup', 'fast', 'slow'] as const;
export type PlanCheckTier = (typeof PLAN_CHECK_TIERS)[number];
export const PLAN_RISK_FLAGS = [
  'deletes_data',
  'changes_public_contract',
  'changes_stored_format',
] as const;
export type PlanRiskFlag = (typeof PLAN_RISK_FLAGS)[number];
export const PLAN_ERROR_CODES = [
  'plan_task_unknown',
  'plan_not_found',
  'plan_not_yours',
  'plan_lead_only',
  'plan_not_linked',
  'plan_task_not_yours',
  'plan_not_open',
  'plan_open_exists',
  'plan_needs_approval',
  'plan_cap',
  'plan_limit',
  'plan_invalid',
  'plan_task_state',
  'plan_wave_not_ready',
  'plan_base_locked',
  'plan_not_ready',
  'plan_finding_open',
  'plan_map_read_only',
  'plan_reviewer_only',
  'plan_review_state',
  'plan_review_running',
  'plan_review_range',
  'plan_finding_state',
  'plan_waits_for_user',
  'plan_files_overlap',
  'plan_branch_unmerged',
  'plan_checks_pending',
  'plan_run_active',
  'plan_repo_path',
  'plan_no_branch',
  'plan_checks_approved',
  'plan_gate_not_passed',
  'plan_no_pr',
  'plan_branch_is_base',
  'plan_branch_taken',
  'plan_branch_frozen',
  'plan_wave_unreviewed',
] as const;
export type PlanErrorCode = (typeof PLAN_ERROR_CODES)[number];

export interface PlanRepoKey {
  readonly key: string;
  readonly label: string;
}

const LOCAL_PREFIX = 'local:';
const HOME_PREFIX = '~/';
const REMOTE_LABEL_SEGMENTS = 2;
const DEFAULT_PORTS: Readonly<Record<string, string>> = { https: '443', http: '80' };
const URL_REMOTE = /^(?<scheme>https?|ssh|git):\/\/(?<authority>[^/]*)(?<path>.*)$/;
const SCP_REMOTE = /^(?:[^@/:]+@)?(?<host>[^@/:]+):(?<path>.+)$/;
const HOST_PORT = /^(?<host>[^:]+)(?::(?<port>\d+))?$/;

function segments(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '');
}

function localKey(input: string, agentId: string): PlanRepoKey | undefined {
  const path = input.replace(/\/+$/, '');
  const parts = segments(path.slice(HOME_PREFIX.length));
  if (parts.length === 0) return undefined;
  return { key: `${LOCAL_PREFIX}${agentId}:${path}`, label: parts[parts.length - 1] };
}

function remotePath(path: string): string {
  return path
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

function remoteKey(hostPort: string, rawPath: string): PlanRepoKey | undefined {
  const path = remotePath(rawPath);
  if (hostPort === '' || path === '') return undefined;
  const key = `${hostPort}/${path}`;
  if (key.startsWith(LOCAL_PREFIX)) return undefined;
  const label = segments(path).slice(-REMOTE_LABEL_SEGMENTS).join('/');
  return { key, label };
}

function urlRemoteKey(scheme: string, authority: string, path: string): PlanRepoKey | undefined {
  const hostPort = HOST_PORT.exec(authority.slice(authority.lastIndexOf('@') + 1))?.groups;
  if (!hostPort) return undefined;
  const host = hostPort.host.toLowerCase();
  const port = hostPort.port;
  const keepPort =
    port !== undefined && scheme.startsWith('http') && port !== DEFAULT_PORTS[scheme];
  return remoteKey(keepPort ? `${host}:${port}` : host, path);
}

function remoteRepoKey(input: string): PlanRepoKey | undefined {
  const url = URL_REMOTE.exec(input)?.groups;
  if (url) return urlRemoteKey(url.scheme, url.authority, url.path);
  if (input.includes('://')) return undefined;
  const scp = SCP_REMOTE.exec(input)?.groups;
  return scp ? remoteKey(scp.host.toLowerCase(), scp.path) : undefined;
}

export function repoKey(input: string, agentId: string): PlanRepoKey | undefined {
  const trimmed = input.trim();
  if (trimmed === '' || trimmed.length > PLAN_REPO_MAX || /[\s?#]/.test(trimmed)) return undefined;
  if (trimmed.startsWith(HOME_PREFIX)) return localKey(trimmed, agentId);
  return remoteRepoKey(trimmed);
}

export function isLocalRepoKey(key: string): boolean {
  return key.startsWith(LOCAL_PREFIX);
}

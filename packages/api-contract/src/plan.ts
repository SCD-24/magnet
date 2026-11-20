/**
 * The plan contract: the facts of the first-party plan tool, written once. It holds the action
 * table (risk, who may call each action, whether it is turned on), the limits, the id patterns,
 * the enums, the error codes and the repo key one plan is filed under. The tool seed, its JSON
 * schemas and the Plan view's response schemas are built on these elsewhere.
 */

export * from './plan-after-pr.js';
export * from './plan-checks.js';
export * from './plan-gate.js';

/** Tool id of the plan tool. */
export const PLAN_TOOL_ID = 'plan';
/** Version of the plan tool's action set. */
export const PLAN_TOOL_VERSION = 1;
/** Destination the plan tool's calls are routed to. */
export const PLAN_DESTINATION = 'internal:plan';

/** How risky one plan action is. */
export type PlanActionRisk = 'read' | 'write-reversible';
/**
 * Whether a sub-agent may call one plan action: 'no'; only on its own plan; only on its own task;
 * read-only; or only as the reviewer.
 */
export type PlanSubAgentAccess = 'no' | 'own_plan' | 'own_task' | 'read_only' | 'reviewer';

/** One row of the plan action table. */
export interface PlanAction {
  readonly name: string;
  readonly risk: PlanActionRisk;
  /** The lead agent may call it. */
  readonly lead: boolean;
  readonly subAgent: PlanSubAgentAccess;
  /**
   * false = the action is seeded and can be granted but the worker answers PLAN_UNAVAILABLE_TEXT
   * and runs nothing; a later set of the program turns it on.
   */
  readonly on: boolean;
}

/** The plan actions, in order. */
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

/** The plan action names, in table order. */
export const PLAN_ACTION_NAMES: readonly string[] = PLAN_ACTIONS.map((action) => action.name);
/** The actions only the lead agent may call: no sub-agent access at all. */
export const PLAN_LEAD_ONLY_ACTIONS: readonly string[] = PLAN_ACTIONS.filter(
  (action) => action.lead && action.subAgent === 'no',
).map((action) => action.name);

/**
 * Looks up one plan action by name.
 * @param name the action name
 * @returns the action's table row, or undefined for an unknown name
 */
export function planAction(name: string): PlanAction | undefined {
  return PLAN_ACTIONS.find((action) => action.name === name);
}

/** What the worker answers for an action that is not turned on. */
export const PLAN_UNAVAILABLE_TEXT =
  'unavailable: this plan action is not turned on yet; nothing ran';

/** Most tasks one plan may hold. */
export const PLAN_MAX_TASKS = 40;
/** Most waves one plan may hold. */
export const PLAN_MAX_WAVES = 8;
/** Most findings one plan may hold. */
export const PLAN_MAX_FINDINGS = 200;
/** Most notes one plan may hold. */
export const PLAN_MAX_NOTES = 100;
/** Most plans one agent may hold that are not shipped or abandoned. */
export const PLAN_MAX_OPEN_PLANS = 20;
/** Most repo maps one agent may hold. */
export const PLAN_MAX_REPO_MAPS = 50;
/** Most checks one verify may run. */
export const PLAN_MAX_CHECKS_PER_VERIFY = 50;
/** Most ids one call may list. */
export const PLAN_MAX_IDS = 40;
/** Longest free text field (a note, a finding, a decision). */
export const PLAN_TEXT_MAX = 4000;
/** Most reviews one plan may hold, counting failed ones. */
export const PLAN_MAX_REVIEWS = 20;
/** Longest summary a reviewer records; equals PLAN_TEXT_MAX. */
export const PLAN_REVIEW_SUMMARY_MAX = 4000;
/** Longest task brief. */
export const PLAN_BRIEF_MAX = 8000;
/** Longest plan or task title. */
export const PLAN_TITLE_MAX = 200;
/** Longest plan context. */
export const PLAN_CONTEXT_MAX = 2000;
/** Longest check command. */
export const PLAN_COMMAND_MAX = 1000;
/** Longest file path. */
export const PLAN_PATH_MAX = 300;
/** Most files one task may list. */
export const PLAN_FILES_MAX = 100;
/** Longest git ref. */
export const PLAN_REF_MAX = 200;
/** Longest repo input. */
export const PLAN_REPO_MAX = 500;
/** Most characters of a repo map. */
export const PLAN_MAP_MAX_CHARS = 65536;
/**
 * Failed attempts on one task before it escalates. A constant here; the program makes it a setting
 * in set E with the other development settings.
 */
export const PLAN_ATTEMPTS_BEFORE_ESCALATION = 3;

/** A plan id: a ULID (the first char is 0-7 because a ULID is 128 bits). */
export const PLAN_ID_PATTERN = '^[0-7][0-9A-HJKMNP-TV-Z]{25}$';
/** A task id within one plan. */
export const PLAN_TASK_ID_PATTERN = '^[a-z0-9][a-z0-9-]{0,31}$';
/** A full git commit sha. */
export const PLAN_SHA_PATTERN = '^[0-9a-f]{40}$';

/** Statuses of a plan. */
export const PLAN_STATUSES = [
  'open',
  'paused',
  'needs_user',
  'ready_to_ship',
  'shipped',
  'abandoned',
] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];
/** Statuses of a task. */
export const PLAN_TASK_STATUSES = ['open', 'started', 'blocked', 'done'] as const;
export type PlanTaskStatus = (typeof PLAN_TASK_STATUSES)[number];
/** Views `show` can return. */
export const PLAN_SHOW_VIEWS = ['summary', 'next', 'brief', 'findings', 'checks'] as const;
export type PlanShowView = (typeof PLAN_SHOW_VIEWS)[number];
/** Targets `state` can move a plan to. */
export const PLAN_STATE_TARGETS = ['pause', 'resume', 'abandon', 'reopen', 'needs_user'] as const;
export type PlanStateTarget = (typeof PLAN_STATE_TARGETS)[number];
/** Operations `task` runs on one task. */
export const PLAN_TASK_OPS = ['start', 'block'] as const;
export type PlanTaskOp = (typeof PLAN_TASK_OPS)[number];
/** Kinds of a recorded decision. */
export const PLAN_DECISION_KINDS = [
  'scope',
  'design',
  'dependency',
  'test',
  'risk',
  'other',
] as const;
export type PlanDecisionKind = (typeof PLAN_DECISION_KINDS)[number];
/** How a plan ships. */
export const PLAN_SHIP_MODES = ['pr', 'push-only', 'local'] as const;
export type PlanShipMode = (typeof PLAN_SHIP_MODES)[number];
/** Complexity of a task. */
export const PLAN_COMPLEXITIES = ['low', 'medium', 'high'] as const;
export type PlanComplexity = (typeof PLAN_COMPLEXITIES)[number];
/** Severity of a finding. */
export const PLAN_FINDING_SEVERITIES = ['blocking', 'major', 'minor'] as const;
export type PlanFindingSeverity = (typeof PLAN_FINDING_SEVERITIES)[number];
/** Verdict of a review. */
export const PLAN_REVIEW_VERDICTS = ['pass', 'changes_requested'] as const;
export type PlanReviewVerdict = (typeof PLAN_REVIEW_VERDICTS)[number];
/** Tier of a check. */
export const PLAN_CHECK_TIERS = ['setup', 'fast', 'slow'] as const;
export type PlanCheckTier = (typeof PLAN_CHECK_TIERS)[number];
/** Risk flags a plan may carry. */
export const PLAN_RISK_FLAGS = [
  'deletes_data',
  'changes_public_contract',
  'changes_stored_format',
] as const;
export type PlanRiskFlag = (typeof PLAN_RISK_FLAGS)[number];
/** Error codes the plan tool answers with. */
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
] as const;
export type PlanErrorCode = (typeof PLAN_ERROR_CODES)[number];

/** The key one plan is filed under, and a short label for it. */
export interface PlanRepoKey {
  readonly key: string;
  readonly label: string;
}

const LOCAL_PREFIX = 'local:';
const HOME_PREFIX = '~/';
/** Last path segments a remote's label shows. */
const REMOTE_LABEL_SEGMENTS = 2;
/** Port a scheme uses when none is given; a port equal to it is dropped from the key. */
const DEFAULT_PORTS: Readonly<Record<string, string>> = { https: '443', http: '80' };
/** `scheme://authority/path`, for the URL schemes a remote may use. */
const URL_REMOTE = /^(?<scheme>https?|ssh|git):\/\/(?<authority>[^/]*)(?<path>.*)$/;
/** `[user@]host:path`: the scp form. */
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

/** Drops leading and trailing slashes and one trailing `.git`; '' when nothing is left. */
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
  // `local:` marks a key built from a home path, and only that: a remote on a host named `local`
  // with a port would read as one, so it gets no key.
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

/**
 * The key one plan is filed under. Pure: no I/O. A `~/` path gives a key local to the agent; a
 * remote (https, http, ssh, git or the scp form) gives `<host>[:<port>]/<path>` with any user and
 * password dropped, so a credential in a remote URL never reaches the key. No remote key starts
 * with `local:`: a remote whose key would is refused.
 * @param input the repo the caller named
 * @param agentId the agent a local path belongs to
 * @returns the key and its label, or undefined when the input is not a repo this accepts
 */
export function repoKey(input: string, agentId: string): PlanRepoKey | undefined {
  const trimmed = input.trim();
  if (trimmed === '' || trimmed.length > PLAN_REPO_MAX || /[\s?#]/.test(trimmed)) return undefined;
  if (trimmed.startsWith(HOME_PREFIX)) return localKey(trimmed, agentId);
  return remoteRepoKey(trimmed);
}

/**
 * Whether a repo key is local to one agent.
 * @param key a key from repoKey
 * @returns true for a `local:` key
 */
export function isLocalRepoKey(key: string): boolean {
  return key.startsWith(LOCAL_PREFIX);
}

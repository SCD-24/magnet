import { PLAN_ATTEMPTS_BEFORE_ESCALATION } from '@magnet/api-contract/plan';
import type { PlanErrorCode, PlanShipMode } from '@magnet/api-contract/plan';
import { escapeMarkup } from '@magnet/runtime-contracts';
import { MAX_TOOL_RESULT_CHARS } from '../activities/untrusted-output.js';

export const PLAN_REFUSAL_HINTS: Readonly<Record<PlanErrorCode, string>> = {
  plan_task_unknown: 'this step is not a task the plan store knows; report it to the user and stop',
  plan_not_found:
    'no plan of yours has that id or repository; check the id with show or create one',
  plan_not_yours:
    'this plan belongs to another agent or task; work only on the plan you were given',
  plan_lead_only: 'only the lead agent may do this; report back to the lead instead',
  plan_not_linked: 'this sub-agent is not linked to a plan; report back to the lead instead',
  plan_task_not_yours: 'you may only change the task you were given; report back to the lead',
  plan_not_open:
    'the plan is paused, waiting for the user, shipped or abandoned; use state to resume or reopen it first',
  plan_open_exists: 'this agent already has an open plan for this repository; show it instead',
  plan_needs_approval:
    'this plan is marked risky and waits for the user to approve it; tell the user and stop',
  plan_cap: 'the plan holds as much as it may; finish or remove items before adding more',
  plan_limit:
    'this agent holds as many open plans or repository maps as it may; ship or abandon a plan, or ask the user to remove an unused repository map',
  plan_invalid: 'an argument is not valid for this plan; check the ids and values and try again',
  plan_task_state: 'a task is not in a state this allows; show the plan to see each task status',
  plan_wave_not_ready: 'finish and verify the earlier wave first',
  plan_base_locked:
    'the base cannot change after work started; abandon and create a new plan if it must',
  plan_not_ready: 'not every task is done yet; finish and verify the open tasks first',
  plan_finding_open: 'a blocking finding is still open; resolve or acknowledge it first',
  plan_map_read_only: 'a sub-agent may only read the repository map; ask the lead to change it',
  plan_reviewer_only: 'only the reviewer that was started for this review can record it',
  plan_review_state: 'this review is not running or was already recorded; nothing was stored',
  plan_review_running: 'a review of this plan is still running; wait for its result',
  plan_review_range:
    'a review needs the plan base (set base_sha with update) and a commit that differs from it',
  plan_finding_state:
    'a finding named here is not open; show the findings view and name only open ones',
  plan_waits_for_user:
    'this plan waits for the answer of the user; tell the user what you asked and stop. Only a new message from the user lets you resume it; you may abandon it instead',
  plan_files_overlap:
    'two tasks of one wave name the same file; give each file to one task per wave (shared_files count too) or move a task to another wave',
  plan_branch_unmerged:
    'a task in scope has a sub-agent branch that is not merged into the plan branch; spawn that task again, or block it and start it to take it over and merge it yourself',
  plan_checks_pending:
    'the checks you proposed wait for the user: tell the user to open the Plans tab and approve them, then verify again',
  plan_run_active: 'a check run or gate of this plan is still in progress; wait for its result',
  plan_repo_path: 'give repo_path: the `~/` path of the repository folder in your computer',
  plan_no_branch: 'record the plan branch with plan update first',
  plan_checks_approved:
    'this repository has approved checks, so your own results are not accepted: call plan verify with repo_path (the `~/` path of the repository folder) so magnet runs them',
  plan_gate_not_passed:
    'the ship gate has not passed for this plan: call plan ship with repo_path and fix what it lists',
  plan_no_pr: 'this plan has no pull request recorded: call plan ship with result {pr_url} first',
  plan_branch_is_base:
    'the plan branch may not be the base branch: record another branch with plan update',
  plan_branch_taken:
    'another plan that is not finished already uses this branch in this repository: choose another branch',
  plan_branch_frozen: 'the branch of a plan that has a gate result cannot be changed',
  plan_wave_unreviewed:
    'this user wants a review after every wave: call plan review on the commit you verified the last wave on, and start the next wave when that review passed',
};

export function escalateNext(limit: number = PLAN_ATTEMPTS_BEFORE_ESCALATION): string {
  return `this task failed verification ${limit} times: stop retrying, set the plan to needs_user with what you tried`;
}
export const ESCALATE_NEXT = escalateNext();
export const EXISTING_PLAN_NOTE =
  'an open plan for this repository already exists; it is returned and nothing was changed';
export const SHIP_NEXT: Readonly<Record<PlanShipMode, string>> = {
  pr: 'open the pull request with your pull-request tool, then call ship again with result.pr_url (an https URL) and result.pr_number',
  'push-only':
    'no pull-request tool is offered on this step, so this plan ships push-only: push the branch, call ship again with result.pushed_sha, and tell the user the branch name so they can open the pull request themselves',
  local: 'this repository has no remote: commit the work and call ship again with an empty result',
};
export const PR_REPORT_NEXT = {
  failed:
    'reopen the plan (plan state, to: reopen), add fix tasks with plan update, then build, verify, review, ship and push as before',
  finished: 'the pull request is finished; the follow-up has stopped',
  idle: 'nothing to do now; the follow-up will look again',
} as const;
export const RECORD_REVIEW_NEXT =
  'recorded; now answer with a short summary of the verdict and the blocking findings, and call nothing else';
export const FINDING_NEXT: Readonly<Record<'fix_task' | 'resolve', string>> = {
  fix_task:
    'the fix task was added; start it like any task, then verify and ask for a new review of the new commit',
  resolve:
    'a blocking finding closed with a reason needs the user to acknowledge it before the plan can ship; tell the user',
};

export const LEFT_NEXT_PREFIX =
  'these sub-agent branches and folders are still there, nothing was deleted: ';
export const LEFT_NEXT_SUFFIX =
  '. `devflow worktrees` lists them; remove one by hand when you no longer need it.';

const KEPT_KEYS: ReadonlySet<string> = new Set(['id', 'status', 'view']);
const MIN_FIELD_CHARS = 40;
const CUT_MARK = ' [cut]';
const HALVES = 2;

export function refusalText(code: PlanErrorCode): string {
  return `plan_refused: ${code} (${PLAN_REFUSAL_HINTS[code]})`;
}

function isKept(key: string | undefined): boolean {
  return key === undefined || KEPT_KEYS.has(key) || key.endsWith('_id');
}

function capped(value: unknown, cap: number, key?: string): unknown {
  if (typeof value === 'string') {
    return isKept(key) || value.length <= cap + CUT_MARK.length
      ? value
      : `${value.slice(0, cap)}${CUT_MARK}`;
  }
  if (Array.isArray(value)) return value.map((v: unknown) => capped(v, cap));
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = capped(v, cap, k);
  return out;
}

function size(value: unknown): number {
  return escapeMarkup(JSON.stringify(value)).length;
}

function longest(value: unknown, key?: string): number {
  if (typeof value === 'string') return isKept(key) ? 0 : value.length;
  if (Array.isArray(value)) return Math.max(0, ...value.map((v: unknown) => longest(v)));
  if (typeof value !== 'object' || value === null) return 0;
  return Math.max(0, ...Object.entries(value).map(([k, v]) => longest(v, k)));
}

export function fitShow(
  result: Record<string, unknown>,
  budget = MAX_TOOL_RESULT_CHARS,
): Record<string, unknown> {
  if (size(result) <= budget) return result;
  const marked = { ...result, truncated: true };
  let [low, high] = [MIN_FIELD_CHARS, longest(result)];
  while (low < high) {
    const mid = low + Math.ceil((high - low) / HALVES);
    if (size(capped(marked, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  return capped(marked, low) as Record<string, unknown>;
}

function shipMode(result: Record<string, unknown>): PlanShipMode | undefined {
  const mode = result['mode'];
  return typeof mode === 'string' && Object.hasOwn(SHIP_NEXT, mode)
    ? (mode as PlanShipMode)
    : undefined;
}

function prReportNext(result: Record<string, unknown>): string {
  const { state, checks } = (result['pr'] ?? {}) as Record<string, unknown>;
  if (state === 'merged' || state === 'closed') return PR_REPORT_NEXT.finished;
  return checks === 'failed' ? PR_REPORT_NEXT.failed : PR_REPORT_NEXT.idle;
}

function findingNext(
  input: Record<string, unknown>,
  result: Record<string, unknown>,
): string | undefined {
  if (input['op'] === 'fix_task') return FINDING_NEXT.fix_task;
  const listed = Array.isArray(result['findings']) && result['findings'].length > 0;
  return input['op'] === 'resolve' && listed ? FINDING_NEXT.resolve : undefined;
}

function leftEntry(entry: unknown): string {
  const { branch, path, state, task } = entry as Record<string, unknown>;
  return state === 'failed'
    ? `${String(branch)} in ${String(path)} may exist (its folder could not be made or recorded, task ${String(task)})`
    : `${String(branch)} in ${String(path)} (${String(state)}, task ${String(task)})`;
}

function standardsNext(result: Record<string, unknown>): string | undefined {
  const standards = result['standards'];
  if (typeof standards !== 'object' || standards === null) return undefined;
  const { state, loosens } = standards as Record<string, unknown>;
  if (state !== 'pending') return undefined;
  const n = typeof loosens === 'number' ? loosens : 0;
  if (n === 1) {
    return "1 value of the repository's standards file waits for the user's decision on the Plans tab; it is not applied; continue with the user's values";
  }
  return `${n} values of the repository's standards file wait for the user's decision on the Plans tab; they are not applied; continue with the user's values`;
}

function leftNext(result: Record<string, unknown>): string | undefined {
  const left = result['left'];
  if (!Array.isArray(left) || left.length === 0) return undefined;
  return `${LEFT_NEXT_PREFIX}${left.map(leftEntry).join(', ')}${LEFT_NEXT_SUFFIX}`;
}

export function renderResult(
  action: string,
  input: Record<string, unknown>,
  result: Record<string, unknown>,
): Record<string, unknown> {
  if (action === 'verify' && result['escalate'] === true) {
    const limit = result['attempt_limit'];
    const known = typeof limit === 'number' && Number.isInteger(limit) && limit > 0;
    return { ...result, next: known ? escalateNext(limit) : ESCALATE_NEXT };
  }
  if (action === 'create' && result['created'] === false) {
    return { ...result, note: EXISTING_PLAN_NOTE };
  }
  if (action === 'ship' && Object.hasOwn(input, 'pr') && !Object.hasOwn(input, 'result')) {
    return { ...result, next: prReportNext(result) };
  }
  const mode = action === 'ship' && !Object.hasOwn(input, 'result') ? shipMode(result) : undefined;
  if (mode !== undefined) return { ...result, next: SHIP_NEXT[mode] };
  if (action === 'record_review') return { ...result, next: RECORD_REVIEW_NEXT };
  const next = action === 'finding' ? findingNext(input, result) : undefined;
  if (next !== undefined) return { ...result, next };
  const left = (action === 'update' ? standardsNext(result) : undefined) ?? leftNext(result);
  if (left !== undefined) return { ...result, next: left };
  return action === 'show' ? fitShow(result) : result;
}

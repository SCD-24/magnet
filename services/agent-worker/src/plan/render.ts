/**
 * What the model sees of a plan call. Pure: no I/O. A refusal carries a hint on what to do next, a
 * result carries advice where the next step is not obvious from the data, and a show result is cut
 * to the tool result budget so the wrapper never has to cut it mid-JSON.
 */
import { PLAN_ATTEMPTS_BEFORE_ESCALATION } from '@magnet/api-contract/plan';
import type { PlanErrorCode, PlanShipMode } from '@magnet/api-contract/plan';
import { escapeMarkup } from '@magnet/runtime-contracts';
import { MAX_TOOL_RESULT_CHARS } from '../activities/untrusted-output.js';

/** One short sentence per plan error code: what the caller does next. */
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

/**
 * Advice on a verify that escalated.
 * @param limit - the user's verify_attempts; the default when the store did not say.
 * @returns the sentence naming that many attempts.
 */
export function escalateNext(limit: number = PLAN_ATTEMPTS_BEFORE_ESCALATION): string {
  return `this task failed verification ${limit} times: stop retrying, set the plan to needs_user with what you tried`;
}
/** Advice on a verify that escalated, at the default number of attempts. */
export const ESCALATE_NEXT = escalateNext();
/** Note on a create that found an open plan. */
export const EXISTING_PLAN_NOTE =
  'an open plan for this repository already exists; it is returned and nothing was changed';
/** How to finish a ship in each mode. */
export const SHIP_NEXT: Readonly<Record<PlanShipMode, string>> = {
  pr: 'open the pull request with your pull-request tool, then call ship again with result.pr_url (an https URL) and result.pr_number',
  'push-only':
    'no pull-request tool is offered on this step, so this plan ships push-only: push the branch, call ship again with result.pushed_sha, and tell the user the branch name so they can open the pull request themselves',
  local: 'this repository has no remote: commit the work and call ship again with an empty result',
};
/** Advice on a pull-request report, by what was reported. */
export const PR_REPORT_NEXT = {
  failed:
    'reopen the plan (plan state, to: reopen), add fix tasks with plan update, then build, verify, review, ship and push as before',
  finished: 'the pull request is finished; the follow-up has stopped',
  idle: 'nothing to do now; the follow-up will look again',
} as const;
/** Advice on a recorded review: the reviewer's last step. */
export const RECORD_REVIEW_NEXT =
  'recorded; now answer with a short summary of the verdict and the blocking findings, and call nothing else';
/** Advice on a finding call, per op. */
export const FINDING_NEXT: Readonly<Record<'fix_task' | 'resolve', string>> = {
  fix_task:
    'the fix task was added; start it like any task, then verify and ask for a new review of the new commit',
  resolve:
    'a blocking finding closed with a reason needs the user to acknowledge it before the plan can ship; tell the user',
};

/** How a result lists the sub-agent branches and folders that are left. */
export const LEFT_NEXT_PREFIX =
  'these sub-agent branches and folders are still there, nothing was deleted: ';
/** Where to find and how to remove what is left. */
export const LEFT_NEXT_SUFFIX =
  '. `devflow worktrees` lists them; remove one by hand when you no longer need it.';

/** Text fields never shortened: ids, statuses and the view name. */
const KEPT_KEYS: ReadonlySet<string> = new Set(['id', 'status', 'view']);
/** Shortest a text field is cut to. */
const MIN_FIELD_CHARS = 40;
const CUT_MARK = ' [cut]';
/** The search for the cap halves its range each step. */
const HALVES = 2;

/**
 * The tool error of a plan refusal.
 * @param code - the plan error code.
 * @returns `plan_refused: <code> (<hint>)`.
 */
export function refusalText(code: PlanErrorCode): string {
  return `plan_refused: ${code} (${PLAN_REFUSAL_HINTS[code]})`;
}

/** True for a key whose text value is never shortened. */
function isKept(key: string | undefined): boolean {
  return key === undefined || KEPT_KEYS.has(key) || key.endsWith('_id');
}

/** A copy of a value with every shortenable text field over `cap` characters cut to it. */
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

/** Characters the wrapper would keep of a result: its escaped JSON. */
function size(value: unknown): number {
  return escapeMarkup(JSON.stringify(value)).length;
}

/** The longest shortenable text field of a value. */
function longest(value: unknown, key?: string): number {
  if (typeof value === 'string') return isKept(key) ? 0 : value.length;
  if (Array.isArray(value)) return Math.max(0, ...value.map((v: unknown) => longest(v)));
  if (typeof value !== 'object' || value === null) return 0;
  return Math.max(0, ...Object.entries(value).map(([k, v]) => longest(v, k)));
}

/**
 * A show result that fits the tool result budget. The longest text fields are shortened first
 * (one cap for all, the highest that fits); ids, statuses and every array entry stay whole.
 * @param result - the show result.
 * @param budget - characters of escaped JSON allowed; MAX_TOOL_RESULT_CHARS by default.
 * @returns the result itself when it fits, else a shortened copy with `truncated: true`.
 */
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

/** The ship mode of a result, if it names one. */
function shipMode(result: Record<string, unknown>): PlanShipMode | undefined {
  const mode = result['mode'];
  return typeof mode === 'string' && Object.hasOwn(SHIP_NEXT, mode)
    ? (mode as PlanShipMode)
    : undefined;
}

/** The advice of a ship that reported the pull request, from the state and checks stored. */
function prReportNext(result: Record<string, unknown>): string {
  const { state, checks } = (result['pr'] ?? {}) as Record<string, unknown>;
  if (state === 'merged' || state === 'closed') return PR_REPORT_NEXT.finished;
  return checks === 'failed' ? PR_REPORT_NEXT.failed : PR_REPORT_NEXT.idle;
}

/**
 * The advice of a finding call. The result names no severity, so a resolve gets the advice on a
 * blocking finding whenever it lists a finding.
 */
function findingNext(
  input: Record<string, unknown>,
  result: Record<string, unknown>,
): string | undefined {
  if (input['op'] === 'fix_task') return FINDING_NEXT.fix_task;
  const listed = Array.isArray(result['findings']) && result['findings'].length > 0;
  return input['op'] === 'resolve' && listed ? FINDING_NEXT.resolve : undefined;
}

/** One entry of `left`, as text; a failed one only may exist. */
function leftEntry(entry: unknown): string {
  const { branch, path, state, task } = entry as Record<string, unknown>;
  return state === 'failed'
    ? `${String(branch)} in ${String(path)} may exist (its folder could not be made or recorded, task ${String(task)})`
    : `${String(branch)} in ${String(path)} (${String(state)}, task ${String(task)})`;
}

/** The advice of a plan update whose repo standards wait for the user; undefined otherwise. */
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

/** The advice listing what is left; undefined when `left` is absent or empty. */
function leftNext(result: Record<string, unknown>): string | undefined {
  const left = result['left'];
  if (!Array.isArray(left) || left.length === 0) return undefined;
  return `${LEFT_NEXT_PREFIX}${left.map(leftEntry).join(', ')}${LEFT_NEXT_SUFFIX}`;
}

/**
 * The result the model sees for one plan call: the store's result plus what to do next.
 * @param action - the plan action.
 * @param input - the validated model input.
 * @param result - the plan function's result.
 * @returns verify with escalate gets `next`; a create that found an open plan gets `note`; a ship
 *   without `result` that returned a mode gets `next` for that mode; a ship with `pr` and no
 *   `result` gets `next` by the reported state and checks, never the open-the-pull-request text; record_review gets `next`;
 *   a finding with op fix_task, or op resolve that lists a finding, gets `next`; an update whose
 *   `standards` state is pending gets `next` saying its values wait for the user; a result with a
 *   non-empty `left` gets `next` listing those sub-agent branches and folders; show is cut to
 *   the budget.
 */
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

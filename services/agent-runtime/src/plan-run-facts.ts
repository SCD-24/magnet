import { createHash } from 'node:crypto';
import { isLocalRepoKey, repoKey } from '@magnet/api-contract/plan';
import { PLAN_RUN_FAILED_TEXT } from '@magnet/runtime-contracts';
import { PlanRunBusy, PlanRunRefused } from './plan-run-client.js';
import type { PlanRunClient, RepoFacts } from './plan-run-client.js';
import type { ApprovedCheck, PlanRunRow, PlanRunStore } from './plan-run-store.js';

/** Seconds a busy or waking VM is given before the call is made again. */
export const PLAN_RUN_BUSY_DELAY_SECONDS = 10;
/** Calls made in all while the VM answers busy. */
export const PLAN_RUN_BUSY_TRIES = 6;
/** Most sub-agent heads one RepoFacts call proves; tasks beyond them count as unmerged. */
export const PLAN_RUN_MAX_ANCESTORS = 64;

/** Minutes a run may take beyond the sum of its check timeouts. */
export const PLAN_RUN_SLACK_MINUTES = 15;
/** The tiers, in the order a run runs and reports them. */
export const TIERS = ['setup', 'fast', 'slow'] as const;

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SHA1_HEAD = /^[0-9a-f]{40}$/;
const SHA256_HEAD = /^[0-9a-f]{64}$/;
const HEAD_SHAPE = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

const BUSY_SENTENCE = 'the computer is busy or still waking up; verify again in a minute';
const NOT_STARTED = 'the checks could not be started';
const NOT_A_REPO = 'repo_path is not a git repository of this agent';

/** The fixed sentence of each run error a user can act on; never the VM's own text. */
const SENTENCES: Readonly<Record<string, string>> = {
  vm_image_outdated: 'restart the computer to update it, then verify again',
  verify_queue_full: 'the computer is busy with other check runs; try again shortly',
  repo_no_git: NOT_A_REPO,
  repo_refused: NOT_A_REPO,
  repo_too_large: "the repository is too large for magnet's check runs",
  repo_grafts:
    'the repository is shallow or uses grafts; fetch its full history, then verify again',
  repo_git_failed: 'git could not read the repository at repo_path',
  verify_timed_out: 'the computer took too long to answer; verify again',
  verify_setup_needs_vsock: 'this computer cannot run a setup check yet; tell the user',
  repo_facts_busy: BUSY_SENTENCE,
  vm_not_ready: BUSY_SENTENCE,
  vm_busy: BUSY_SENTENCE,
  plan_repo_mismatch: 'repo_path is not the repository of this plan',
  repo_sha256:
    "this repository uses SHA-256 object names; magnet's check runs do not support that yet",
  no_checks_in_scope:
    'no approved check is switched on for this scope; ask the user to approve or switch one on in the Plans tab',
  plan_base_invalid:
    "the plan's base is not a full commit id, so a check's affected command cannot run; fix the plan's base or switch affected tests off, then verify again",
  verify_refused: NOT_STARTED,
  caller_not_allowed: NOT_STARTED,
  agent_not_owned: NOT_STARTED,
  invalid: NOT_STARTED,
  refused: NOT_STARTED,
  repo_head_invalid: NOT_STARTED,
};

/**
 * The tool result text of a run that failed with `code`: the fixed sentence of a code a user can
 * act on, else the plain failure text.
 * @param code - the run's error code.
 * @returns the text; never anything the VM sent.
 */
export function failureText(code: string | null): string {
  return (code === null ? undefined : SENTENCES[code]) ?? PLAN_RUN_FAILED_TEXT;
}

/** A refusal of the VM (or a busy VM after every try): the code the run fails with. */
export class PlanRunStopped extends Error {
  constructor(readonly code: string) {
    super(`plan run stopped: ${code}`);
    this.name = 'PlanRunStopped';
  }
}

/**
 * Wait `ms`, rejecting when `signal` aborts.
 * @param ms - the wait.
 * @param signal - the activity's cancellation, when known.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Call `fn`; on PlanRunBusy wait PLAN_RUN_BUSY_DELAY_SECONDS and call again, at most
 * PLAN_RUN_BUSY_TRIES calls in all and never waiting past `deadline`. A busy VM after the last
 * try, and any PlanRunRefused, is thrown as PlanRunStopped with its code; nothing is retried
 * for any other error.
 * @param fn - the VM call.
 * @param deadline - epoch ms the run must end by.
 * @param signal - the activity's cancellation, when known.
 * @returns the call's answer.
 */
export async function withBusyRetry<T>(
  fn: () => Promise<T>,
  deadline: number,
  signal?: AbortSignal,
): Promise<T> {
  const delay = PLAN_RUN_BUSY_DELAY_SECONDS * MS_PER_SECOND;
  for (let tries = 1; ; tries += 1) {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof PlanRunRefused) throw new PlanRunStopped(error.code);
      if (!(error instanceof PlanRunBusy)) throw error;
      const last = tries >= PLAN_RUN_BUSY_TRIES || Date.now() + delay > deadline;
      if (last) throw new PlanRunStopped(error.code);
    }
    await sleep(delay, signal);
  }
}

/**
 * The error code of the binding: '' when the folder is the plan's repository and its head can
 * be verified. The folder must give the plan's repo key (its origin URL, or its path for a
 * local key); a head must be a 40-hex object name.
 * @param run - the run and its plan.
 * @param facts - the VM's answer.
 * @returns '' or the code the run fails with.
 */
export function bindingError(run: PlanRunRow, facts: RepoFacts): string {
  const local = isLocalRepoKey(run.plan.repoKey);
  const source = local ? (run.repoPath ?? '') : facts.originUrl;
  if (repoKey(source, run.plan.agentId)?.key !== run.plan.repoKey) return 'plan_repo_mismatch';
  if (SHA256_HEAD.test(facts.headSha)) return 'repo_sha256';
  return SHA1_HEAD.test(facts.headSha) ? '' : 'repo_head_invalid';
}

/** The heads one RepoFacts call proves: distinct, well formed, at most the cap. */
export function ancestorShas(heads: ReadonlyMap<string, string>): string[] {
  const distinct = [...new Set([...heads.values()].filter((h) => HEAD_SHAPE.test(h)))];
  return distinct.slice(0, PLAN_RUN_MAX_ANCESTORS);
}

/**
 * The tasks whose sub-agent head is not proven to be in the verified commit: a head that is
 * not among `shas`, or whose answer is anything but true. A head of '' (the newest sub-agent row
 * has none while its worktree is still to be merged) is never proven. A task without a
 * sub-agent row has nothing to prove.
 * @param taskIds - the run's tasks, in order.
 * @param heads - each task's sub-agent head.
 * @param shas - the heads sent, in order.
 * @param ancestors - the VM's answer, one per sent head.
 * @returns the unmerged task ids, in the run's order.
 */
export function unmergedTasks(
  taskIds: readonly string[],
  heads: ReadonlyMap<string, string>,
  shas: readonly string[],
  ancestors: readonly boolean[],
): string[] {
  return taskIds.filter((id) => {
    const head = heads.get(id);
    if (head === undefined) return false;
    const at = shas.indexOf(head);
    return at === -1 || ancestors[at] !== true;
  });
}

/** The dependency hash of the head out of `devflow changes --machine`; '' unless well formed. */
export function depsHashOf(changesJson: string): string {
  try {
    const parsed: unknown = JSON.parse(changesJson);
    const data = (parsed as { data?: { depsHash?: unknown } } | null)?.data;
    const hash = data?.depsHash;
    return typeof hash === 'string' && SHA256_HEAD.test(hash) ? hash : '';
  } catch {
    return '';
  }
}

/**
 * The daemon's cache seed: the sha256 of the repo key, the dependency hash (the head commit
 * when it is unknown, so nothing is shared by accident) and the setup's approval hash.
 * @param input - the repo key, dependency hash, head commit and setup approval hash.
 * @returns 64 hex characters.
 */
export function cacheSeed(input: {
  repoKey: string;
  depsHash: string;
  head: string;
  setupHash: string;
}): string {
  const deps = input.depsHash === '' ? input.head : input.depsHash;
  const text = `${input.repoKey}\n${deps}\n${input.setupHash}`;
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** What the binding step proved about one run. */
export interface BoundRun {
  head: string;
  depsHash: string;
  /** The `devflow changes` answer of the head, as the VM sent it. */
  changesJson: string;
  unmerged: string[];
}

/** What the binding step needs. */
export interface FactsDeps {
  store: PlanRunStore;
  planRuns: PlanRunClient;
  userId: string;
  signal?: AbortSignal;
}

/**
 * Read the facts of the run's repository in one RepoFacts call (busy VMs retried) and prove the
 * binding: the folder is the plan's repository and each task's sub-agent head is an ancestor of
 * the head. Throws PlanRunStopped with the code the run fails with.
 * @param deps - the store, the VM client, the user and the cancellation.
 * @param run - the run and its plan.
 * @param deadline - epoch ms the run must end by.
 * @returns the head, its dependency hash and the unmerged tasks.
 */
export async function bindRun(
  deps: FactsDeps,
  run: PlanRunRow,
  deadline: number,
): Promise<BoundRun> {
  const heads = await deps.store.taskHeads(run.plan.id, run.taskIds);
  const shas = ancestorShas(heads);
  const facts = await withBusyRetry(
    () => deps.planRuns.repoFacts(factsRequest(deps.userId, run, shas)),
    deadline,
    deps.signal,
  );
  const error = bindingError(run, facts);
  if (error !== '') throw new PlanRunStopped(error);
  const unmerged = unmergedTasks(run.taskIds, heads, shas, facts.ancestors);
  return {
    head: facts.headSha,
    depsHash: depsHashOf(facts.changesJson),
    changesJson: facts.changesJson,
    unmerged,
  };
}

function factsRequest(userId: string, run: PlanRunRow, shas: string[]) {
  return {
    ...{ userId, agentId: run.agentId, repoPath: run.repoPath ?? '' },
    ...{ branch: run.plan.branch ?? '', baseSha: run.plan.baseSha ?? '' },
    ...{ baseRef: run.plan.baseRef ?? '', wantChanges: true, wantSecrets: false },
    ancestorShas: shas,
  };
}

/** The checks one run sends to the VM. */
export interface Scope {
  setup?: ApprovedCheck;
  checks: ApprovedCheck[];
}

/**
 * The enabled setup check and the enabled checks of the run's scope (fast for a wave, fast and
 * slow for the plan), in tier then id order.
 * @param all - the repository's enabled approved checks.
 * @param scope - the run's scope.
 * @returns the setup check, when there is one, and the checks.
 */
export function scoped(all: ApprovedCheck[], scope: string | null): Scope {
  const tiers = scope === 'plan' ? ['fast', 'slow'] : ['fast'];
  const order = (c: ApprovedCheck) => TIERS.indexOf(c.tier);
  const checks = all.filter((c) => tiers.includes(c.tier));
  checks.sort((a, b) => order(a) - order(b) || (a.id < b.id ? -1 : 1));
  const setup = all.find((c) => c.tier === 'setup');
  return setup === undefined ? { checks } : { setup, checks };
}

/**
 * The one deadline of a run, across every activity retry and the rerun: its start plus
 * PLAN_RUN_MAX_MINUTES, or sooner the sum of its timeouts plus PLAN_RUN_SLACK_MINUTES.
 * @param startedAt - when the store started the run.
 * @param maxMinutes - PLAN_RUN_MAX_MINUTES.
 * @param scope - the checks of the run.
 * @returns epoch ms.
 */
export function deadlineOf(startedAt: Date, maxMinutes: number, scope: Scope): number {
  const all = scope.setup === undefined ? scope.checks : [scope.setup, ...scope.checks];
  const slack = PLAN_RUN_SLACK_MINUTES * SECONDS_PER_MINUTE;
  const sum = all.reduce((n, c) => n + c.timeoutS, 0) + slack;
  const budget = Math.min(maxMinutes * SECONDS_PER_MINUTE, sum);
  return startedAt.getTime() + budget * MS_PER_SECOND;
}

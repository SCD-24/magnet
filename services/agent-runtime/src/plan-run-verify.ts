import { withUserContext } from '@magnet/db';
import { PLAN_RUN_FAILED_TEXT } from '@magnet/runtime-contracts';
import type { RunPlanRunResult } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { DEV_SETTING_FALLBACK, loadDevSettings } from './dev-settings.js';
import type { DevSettingValues } from './dev-settings.js';
import { budgetTimeoutS, loadBudgets } from './plan-run-budget.js';
import type { Budget } from './plan-run-budget.js';
import type { PlanRunClient, PlanRunStatus } from './plan-run-client.js';
import {
  bindRun,
  cacheSeed,
  deadlineOf,
  failureText,
  PlanRunStopped,
  scoped,
  withBusyRetry,
} from './plan-run-facts.js';
import type { Scope } from './plan-run-facts.js';
import { FINISHED, LIVE, POLL_MS, pollRun, refuseRun } from './plan-run-poll.js';
import type { ApprovedCheck, PlanRunRow, PlanRunStore, VerifyAnswer } from './plan-run-store.js';
import type { VerifyResultIn } from './plan-run-store.js';
import {
  approved,
  attemptResults,
  emptyResult,
  needsRerun,
  resultIn,
  SHA256,
} from './plan-run-verify-results.js';
import { attemptOf, render } from './plan-run-verify-text.js';
import type { BudgetNote, WaveLines } from './plan-run-verify-text.js';
import { baseUnusable, fallbackOf, planWave, retryCommands } from './plan-run-verify-wave.js';
import type { WavePlan } from './plan-run-verify-wave.js';

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const RERUN_ATTEMPT = 2;

/** What runVerify needs. */
export interface VerifyDeps {
  store: PlanRunStore;
  planRuns: PlanRunClient;
  userId: string;
  maxMinutes: number;
  signal?: AbortSignal;
  heartbeat?: () => void;
  /** Reads the user's dev settings and check history; unset, the settings' defaults apply and no budget does. */
  pool?: pg.Pool;
  /** Receives a failed settings read; never a command, script, output or report. */
  logger?: { warn(obj: object, msg: string): void };
}

interface Session extends VerifyDeps {
  run: PlanRunRow;
  commit: string;
  deadline: number;
  seed: string;
  /** Timeouts in seconds that replace a check's approved one (check_budget `fail`). */
  limits?: ReadonlyMap<string, number>;
  /** The commands sent instead of the approved ones, by check id (a wave's affected commands). */
  commands?: ReadonlyMap<string, string>;
}

function startRequest(s: Session, runId: string, scope: Scope) {
  const { setup } = scope;
  return {
    ...{ userId: s.userId, agentId: s.run.agentId, runId, repoPath: s.run.repoPath ?? '' },
    commitSha: s.commit,
    ...(setup === undefined
      ? {}
      : {
          setup: {
            command: setup.command,
            timeoutS: setup.timeoutS,
            expectedScriptSha256: setup.scriptSha256,
          },
        }),
    checks: scope.checks.map((c) => ({
      ...{
        id: c.id,
        command: s.commands?.get(c.id) ?? c.command,
        timeoutS: s.limits?.get(c.id) ?? c.timeoutS,
      },
      ...{ expectedScriptSha256: c.scriptSha256, reportPath: c.reportPath ?? '' },
    })),
    ...{ cacheSeed: s.seed, resolveOnly: false },
  };
}

async function daemonRun(s: Session, runId: string, scope: Scope): Promise<PlanRunStatus> {
  await withBusyRetry(() => s.planRuns.start(startRequest(s, runId, scope)), s.deadline, s.signal);
  return pollRun({ ...s, agentId: s.run.agentId }, runId);
}

/** The second daemon run of the failed checks, with the same setup; undefined when it fails. */
async function rerun(s: Session, scope: Scope): Promise<PlanRunStatus | undefined> {
  const { rerunId } = s.run;
  if (rerunId === null || Date.now() + POLL_MS > s.deadline) return undefined;
  try {
    const status = await daemonRun(s, rerunId, scope);
    return status.error === '' ? status : undefined;
  } catch (error) {
    if (error instanceof PlanRunStopped) return undefined;
    throw error;
  }
}

/** What the user's settings and check history decide for one run. */
interface Policy {
  rerun: boolean;
  affected: boolean;
  limits: ReadonlyMap<string, number>;
  notes: ReadonlyMap<string, BudgetNote>;
}

function policyOf(set: DevSettingValues, budgets: Map<string, Budget>, scope: Scope): Policy {
  const limits = new Map<string, number>();
  const notes = new Map<string, BudgetNote>();
  for (const [id, budget] of budgets) {
    const approvedS = scope.checks.find((c) => c.id === id)?.timeoutS ?? 0;
    const limitS =
      set.checkBudget === 'fail' ? budgetTimeoutS(approvedS, budget.budgetMs) : approvedS;
    if (limitS < approvedS) limits.set(id, limitS);
    notes.set(id, limitS < approvedS ? { ...budget, limitS } : budget);
  }
  return { rerun: set.rerunFailed, affected: set.affectedTests, limits, notes };
}

function noBudget(s: Session): void {
  s.logger?.warn({ event: 'plan_run.budget_unreadable' }, 'time budgets unreadable; none applies');
}

/** The budgets of the run's checks; none, with one warning, when the read fails. */
async function readBudgets(
  c: pg.PoolClient,
  s: Session,
  scope: Scope,
  set: DevSettingValues,
): Promise<Map<string, Budget>> {
  if (set.checkBudget !== 'warn' && set.checkBudget !== 'fail') return new Map();
  try {
    return await loadBudgets(c, s.run, scope.checks, set.checkBudgetPercent);
  } catch {
    noBudget(s);
    return new Map();
  }
}

/**
 * The user's dev settings for the run's agent and the time budgets they ask for, read once; the
 * settings' defaults and no budget without a pool or when the settings read fails.
 */
async function readPolicy(s: Session, scope: Scope): Promise<Policy> {
  const { agentId } = s.run;
  if (s.pool === undefined) {
    noBudget(s);
    return policyOf(DEV_SETTING_FALLBACK, new Map(), scope);
  }
  try {
    return await withUserContext(s.pool, s.userId, async (c) => {
      const set = await loadDevSettings(c, agentId, null);
      return policyOf(set, await readBudgets(c, s, scope, set), scope);
    });
  } catch {
    s.logger?.warn(
      { event: 'plan_run.rerun_setting_unreadable', agentId },
      'rerun setting unreadable; its default applies',
    );
    return policyOf(DEV_SETTING_FALLBACK, new Map(), scope);
  }
}

/** The affected_tests setting before the first daemon call; on when unread (readPolicy warns). */
async function affectedOn(deps: VerifyDeps, run: PlanRunRow): Promise<boolean> {
  if (deps.pool === undefined) return DEV_SETTING_FALLBACK.affectedTests;
  try {
    const set = await withUserContext(deps.pool, deps.userId, (c) =>
      loadDevSettings(c, run.agentId, null),
    );
    return set.affectedTests;
  } catch {
    return true;
  }
}

const NOT_RUN: Ran = { results: [], fellBack: new Set() };

/** What runChecks recorded, and the checks that ran their full command after their affected one. */
interface Ran {
  results: VerifyResultIn[];
  fellBack: ReadonlySet<string>;
}

/** The results of the second run: the retried checks as attempt 2, the fall-back ones as 1. */
function secondResults(
  second: PlanRunStatus | undefined,
  retried: Scope,
  back: ApprovedCheck[],
): VerifyResultIn[] {
  const status = second ?? { state: 'done' as const, results: [], stopped: false, error: '' };
  const again = second === undefined || retried.checks.length === 0 ? [] : [retried];
  return [
    ...again.flatMap((sc) => attemptResults(sc, status, RERUN_ATTEMPT)),
    ...(back.length === 0 ? [] : attemptResults({ checks: back }, status, 1)),
  ];
}

/** What the second daemon run of a verify is built from. */
interface Again {
  s: Session;
  wave?: WavePlan;
  sent: Scope;
  rec: Scope;
  results: VerifyResultIn[];
}

/** The second run: the failed checks again, and the fall-back checks with their full command. */
async function secondRun(a: Again, failed: ApprovedCheck[], back: ApprovedCheck[]) {
  const ids = new Set([...failed, ...back].map((c) => c.id));
  const retried = new Set(failed.map((c) => c.id));
  const scope = { ...a.sent, checks: a.sent.checks.filter((c) => ids.has(c.id)) };
  const second = await rerun({ ...a.s, commands: retryCommands(a.wave, retried) }, scope);
  const withSetup = a.results.some((r) => r.tier === 'setup') ? a.rec : { checks: a.rec.checks };
  const retry = { ...withSetup, checks: a.rec.checks.filter((c) => retried.has(c.id)) };
  return secondResults(second, retry, back);
}

/** The run that stopped at a changed setup script: only the setup is recorded. */
function setupChanged(scope: Scope, first: PlanRunStatus): Ran {
  if (scope.setup === undefined) throw new PlanRunStopped('verify_failed');
  const changed = { ...(first.setup ?? emptyResult(scope.setup.id)), ran: false };
  return {
    results: [resultIn(scope.setup, 1, { ...changed, scriptChanged: true })],
    fellBack: new Set(),
  };
}

async function runChecks(
  s: Session,
  scope: Scope,
  rerunOn: boolean,
  wave?: WavePlan,
): Promise<Ran> {
  const sent = wave?.send ?? scope;
  const rec = wave?.recorded ?? scope;
  const first = await daemonRun({ ...s, commands: wave?.commands }, s.run.id, sent);
  if (first.error === 'setup_script_changed') return setupChanged(scope, first);
  const found = (c: ApprovedCheck) =>
    approved(
      c,
      first.results.find((r) => r.id === c.id),
    );
  const back = fallbackOf(wave, found);
  const fellBack = new Set(back.map((c) => c.id));
  const results = attemptResults(rec, first, 1).filter((r) => !fellBack.has(r.check_id));
  const failed = rerunOn ? rec.checks.filter((c) => needsRerun(found(c))) : [];
  if (failed.length + back.length === 0) return { results, fellBack };
  const again = { s, wave, sent, rec, results };
  return { results: [...results, ...(await secondRun(again, failed, back))], fellBack };
}

/** The user's attempt limit from the store's answer; undefined unless a positive integer. */
function attemptLimitOf(answer: VerifyAnswer): number | undefined {
  const n = answer.attempt_limit;
  return Number.isInteger(n) && n! > 0 ? n : undefined;
}

async function finish(
  s: Session,
  results: VerifyResultIn[],
  extra: { unmerged: string[]; notes: ReadonlyMap<string, BudgetNote>; wave?: WaveLines },
) {
  const { unmerged, notes, wave } = extra;
  const facts = { unmerged_task_ids: unmerged };
  const answer: VerifyAnswer = await s.store.finishVerify(s.run.id, results, facts);
  const unresolved = results.filter((r) => r.script_changed && !SHA256.test(r.script_sha256 ?? ''));
  return render(s.run, s.commit, {
    ...{ passed: answer.run_passed, attempts: results.map(attemptOf) },
    ...{ unresolved: new Set(unresolved.map((r) => r.check_id)), done: answer.done ?? [] },
    ...{ unmerged: answer.unmerged ?? [], escalate: answer.escalate === true },
    ...{ attemptLimit: attemptLimitOf(answer), notes, wave },
  });
}

/** A finished run's result, rebuilt from the stored rows; nothing is written. */
async function rebuild(deps: VerifyDeps, run: PlanRunRow): Promise<RunPlanRunResult> {
  const fromResults =
    run.state !== 'lost' && (run.error === null || run.error === 'no_checks_changed');
  if (!fromResults || run.commitSha === null) {
    return { content: failureText(run.error), taint: [], isError: true };
  }
  const stored = await deps.store.storedResults(run.id);
  const changed = stored.filter((r) => r.scriptChanged).map((r) => r.checkId);
  const cards = await deps.store.changedCards(run.plan.repoKey, changed);
  const tasks = run.state === 'passed' ? await deps.store.taskStates(run.plan.id, run.taskIds) : [];
  const status = (s: string) =>
    run.taskIds.filter((id) => tasks.some((t) => t.id === id && t.status === s));
  return render(run, run.commitSha, {
    ...{ passed: run.state === 'passed', attempts: stored },
    ...{ unresolved: new Set(changed.filter((id) => !cards.has(id))), done: status('done') },
    ...{ unmerged: status('started'), escalate: false },
  });
}

/** Bind the run, start it at the proven head (or its stored commit), run the checks, finish it. */
async function verifyBound(deps: VerifyDeps, run: PlanRunRow, scope: Scope, zero: boolean) {
  const minutes = deps.maxMinutes * SECONDS_PER_MINUTE * MS_PER_SECOND;
  const bound = await bindRun(deps, run, (run.startedAt?.getTime() ?? Date.now()) + minutes);
  const started = await deps.store.startRun(run.id, bound.head);
  const same = started.commit === bound.head;
  const s: Session = {
    ...{ ...deps, run, commit: started.commit },
    deadline: deadlineOf(started.startedAt, deps.maxMinutes, scope),
    seed: cacheSeed({
      ...{ repoKey: run.plan.repoKey, depsHash: same ? bound.depsHash : '', head: started.commit },
      setupHash: scope.setup?.approvalHash ?? '',
    }),
  };
  // A head read again on a retry proves nothing about the stored commit: no task is marked done.
  const unmerged = same ? bound.unmerged : run.taskIds;
  const policy = zero ? undefined : await readPolicy(s, scope);
  const live = policy === undefined ? s : { ...s, limits: policy.limits };
  // The changes read belongs to the head just proven; a stored commit it differs from selects nothing.
  const pick = policy?.affected === true && same;
  const wave = pick ? planWave(run, scope, bound.changesJson) : undefined;
  const ran = policy === undefined ? NOT_RUN : await runChecks(live, scope, policy.rerun, wave);
  const lines = wave && { skipped: wave.skipped, fellBack: ran.fellBack };
  return finish(s, ran.results, { unmerged, notes: policy?.notes ?? new Map(), wave: lines });
}

/**
 * Run a verify run: prove the binding, run the approved checks of its scope with their approved
 * script hashes on the plan branch's head in the VM, rerun failures once and record the outcome
 * through the store's functions. A finished run returns its result rebuilt from the stored rows.
 * Safe to call again after a crash at any point.
 * @param deps - the store, the VM client, the user, the run budget, cancellation and heartbeat.
 * @param run - the run and its plan.
 * @returns the tool result: framed as untrusted when checks are reported, a plain refusal else.
 */
export async function runVerify(deps: VerifyDeps, run: PlanRunRow): Promise<RunPlanRunResult> {
  if (FINISHED.has(run.state)) return rebuild(deps, run);
  if (!LIVE.has(run.state)) return { content: PLAN_RUN_FAILED_TEXT, taint: [], isError: true };
  const zero = run.args['no_checks'] === true;
  const scope = zero
    ? { checks: [] }
    : scoped(await deps.store.approvedChecks(run.plan.repoKey), run.scope);
  if (!zero && scope.checks.length === 0) return refuseRun(deps.store, run, 'no_checks_in_scope');
  // The base is checked from the stored rows before the daemon is asked anything. Slightly stricter
  // than planWave: a check its paths would skip still counts when it has an affected command.
  if (!zero && baseUnusable(run, scope) && (await affectedOn(deps, run))) {
    return refuseRun(deps.store, run, 'plan_base_invalid');
  }
  try {
    return await verifyBound(deps, run, scope, zero);
  } catch (error) {
    if (error instanceof PlanRunStopped) return refuseRun(deps.store, run, error.code);
    throw error;
  }
}

import { createHash } from 'node:crypto';
import { PLAN_ATTEMPTS_BEFORE_ESCALATION } from '@magnet/api-contract/plan';
import { withUserContext } from '@magnet/db';
import { PLAN_RUN_FAILED_TEXT, PLAN_RUN_UNTRUSTED_TAINT } from '@magnet/runtime-contracts';
import type { RunPlanRunResult } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { frameAgentMessage } from './agent-message-frame.js';
import { DEV_SETTING_FALLBACK, loadDevSettings } from './dev-settings.js';
import type { PlanRunClient, PlanRunResult, PlanRunStatus } from './plan-run-client.js';
import {
  bindRun,
  cacheSeed,
  deadlineOf,
  failureText,
  PlanRunStopped,
  scoped,
  TIERS,
  withBusyRetry,
} from './plan-run-facts.js';
import type { Scope } from './plan-run-facts.js';
import { FINISHED, LIVE, POLL_MS, pollRun, refuseRun } from './plan-run-poll.js';
import { readTestReport } from './plan-report.js';
import { cleanTail, cleanText } from './plan-run-text.js';
import type { ApprovedCheck, PlanRunRow, PlanRunStore, VerifyAnswer } from './plan-run-store.js';
import type { VerifyResultIn } from './plan-run-store.js';

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const RERUN_ATTEMPT = 2;
const OUTPUT_SHOWN = 1500;
const OUTPUT_SENT = 65536;
const SCRIPT_MAX = 16384;
const INT_MAX = 999_999_999;
const SHORT_COMMIT = 12;
const SHA256 = /^[0-9a-f]{64}$/;

const escalateNext = (limit: number) =>
  `this task failed verification ${limit} times: stop retrying, set the plan to needs_user with what you tried`;
const CHANGED = 'its script changed since the user approved it; a new approval card is waiting';
const SETUP_CHANGED =
  'the setup script changed since the user approved it; a new approval card is waiting';
const UNRESOLVED =
  'magnet could not read its script in this commit; fix the command or the script, then propose it again with plan checks';
const ZERO_SET = 'no checks ran: the user set this repository to have none';
const ZERO_OFF =
  'no checks ran: the user switched "this repository has no checks" off; verify again';
const UNMERGED = 'not marked done - its sub-agent branch is not in the verified commit: ';

/** What runVerify needs. */
export interface VerifyDeps {
  store: PlanRunStore;
  planRuns: PlanRunClient;
  userId: string;
  maxMinutes: number;
  signal?: AbortSignal;
  heartbeat?: () => void;
  /** Reads the user's rerun_failed setting; unset, the setting's default applies. */
  pool?: pg.Pool;
  /** Receives a failed settings read; never a command, script, output or report. */
  logger?: { warn(obj: object, msg: string): void };
}

interface Session extends VerifyDeps {
  run: PlanRunRow;
  commit: string;
  deadline: number;
  seed: string;
}

/** One attempt as the text shows it. */
interface Attempt {
  checkId: string;
  attempt: number;
  tier: string;
  ran: boolean;
  timedOut: boolean;
  exitCode: number | null;
  durationMs: number | null;
  scriptChanged: boolean;
  outputTail: string;
}

function int(value: number, min: number): number | undefined {
  const n = Math.round(value);
  return Number.isFinite(n) && n >= min && n <= INT_MAX ? n : undefined;
}

/** The script fields the store accepts: a hash of the text sent, or both empty for unresolved. */
function scriptFields(r: PlanRunResult): Pick<VerifyResultIn, 'script_text' | 'script_sha256'> {
  const { scriptText: text, scriptSha256: sha } = r;
  if (sha === '' && text === '' && r.scriptChanged && !r.ran) {
    return { script_text: '', script_sha256: '' };
  }
  const hashed = createHash('sha256').update(text, 'utf8').digest('hex');
  const ok =
    SHA256.test(sha) && hashed === sha && text.length <= SCRIPT_MAX && cleanText(text) === text;
  return ok ? { script_text: text, script_sha256: sha } : {};
}

function testsOf(r: PlanRunResult): Pick<VerifyResultIn, 'tests'> {
  if (r.report.length === 0) return {};
  const tests = readTestReport(r.report, r.reportTruncated).filter((t) => t.name !== '');
  return {
    tests: tests.map((t) => ({ name: t.name, outcome: t.outcome, duration_ms: t.durationMs })),
  };
}

/** A result that ran a script other than the approved one did not run the approved check. */
function approved(check: ApprovedCheck, r?: PlanRunResult): PlanRunResult | undefined {
  const other =
    r !== undefined && r.ran && !r.scriptChanged && r.scriptSha256 !== check.scriptSha256;
  return other ? { ...r, ran: false, scriptChanged: true } : r;
}

/** One attempt in the store's shape; a check the VM did not report is one that did not run. */
function resultIn(check: ApprovedCheck, attempt: number, reported?: PlanRunResult): VerifyResultIn {
  const r = approved(check, reported);
  const base = { check_id: check.id, attempt, tier: check.tier, command: check.command };
  if (r === undefined) return { ...base, timed_out: false, ran: false, script_changed: false };
  const exit = int(r.exitCode, -INT_MAX);
  const duration = int(r.durationMs, 0);
  return {
    ...{ ...base, timed_out: r.timedOut, ran: r.ran, script_changed: r.scriptChanged },
    ...(exit === undefined ? {} : { exit_code: exit }),
    ...(duration === undefined ? {} : { duration_ms: duration }),
    ...{ output_tail: cleanTail(r.outputTail, OUTPUT_SENT), ...scriptFields(r), ...testsOf(r) },
  };
}

function attemptResults(scope: Scope, status: PlanRunStatus, attempt: number): VerifyResultIn[] {
  const seen = new Map<string, PlanRunResult>();
  for (const r of status.results) if (!seen.has(r.id)) seen.set(r.id, r);
  const checks = scope.checks.map((c) => resultIn(c, attempt, seen.get(c.id)));
  const { setup } = scope;
  if (setup === undefined || status.setup === undefined) return checks;
  return [resultIn(setup, attempt, status.setup), ...checks];
}

function needsRerun(r: PlanRunResult | undefined): boolean {
  return r !== undefined && r.ran && !r.scriptChanged && (r.timedOut || r.exitCode !== 0);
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
      ...{ id: c.id, command: c.command, timeoutS: c.timeoutS },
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

/** The user's rerun_failed for the run's agent; its default without a pool or when the read fails. */
async function rerunEnabled(s: Session): Promise<boolean> {
  if (s.pool === undefined) return DEV_SETTING_FALLBACK.rerunFailed;
  const { agentId } = s.run;
  try {
    const set = await withUserContext(s.pool, s.userId, (c) => loadDevSettings(c, agentId, null));
    return set.rerunFailed;
  } catch {
    s.logger?.warn(
      { event: 'plan_run.rerun_setting_unreadable', agentId },
      'rerun setting unreadable; its default applies',
    );
    return DEV_SETTING_FALLBACK.rerunFailed;
  }
}

async function runChecks(s: Session, scope: Scope): Promise<VerifyResultIn[]> {
  const rerunOn = await rerunEnabled(s);
  const first = await daemonRun(s, s.run.id, scope);
  if (first.error === 'setup_script_changed') {
    if (scope.setup === undefined) throw new PlanRunStopped('verify_failed');
    const changed = { ...(first.setup ?? emptyResult(scope.setup.id)), ran: false };
    return [resultIn(scope.setup, 1, { ...changed, scriptChanged: true })];
  }
  const results = attemptResults(scope, first, 1);
  const found = (c: ApprovedCheck) =>
    approved(
      c,
      first.results.find((r) => r.id === c.id),
    );
  const failed = rerunOn ? scope.checks.filter((c) => needsRerun(found(c))) : [];
  if (failed.length === 0) return results;
  const again = { ...scope, checks: failed };
  const second = await rerun(s, again);
  if (second === undefined) return results;
  const withSetup = results.some((r) => r.tier === 'setup') ? again : { checks: failed };
  return [...results, ...attemptResults(withSetup, second, RERUN_ATTEMPT)];
}

function emptyResult(id: string): PlanRunResult {
  return {
    ...{ id, exitCode: 0, durationMs: 0, outputTail: '', timedOut: false, ran: false },
    ...{ scriptText: '', scriptSha256: '', scriptChanged: true, report: new Uint8Array() },
    reportTruncated: false,
  };
}

function ok(a: Attempt): boolean {
  return a.ran && !a.timedOut && a.exitCode === 0 && !a.scriptChanged;
}

function lineOf(attempts: Attempt[], unresolved: boolean): string {
  const last = attempts[attempts.length - 1]!;
  const first = attempts[0]!;
  const head = `${last.checkId} (${last.tier}): `;
  if (last.scriptChanged) {
    const changed = last.tier === 'setup' ? SETUP_CHANGED : CHANGED;
    return `${head}not run: ${unresolved ? UNRESOLVED : changed}`;
  }
  if (!last.ran) return `${head}not run`;
  if (last.timedOut) return `${head}timed out`;
  if (attempts.length > 1 && ok(last) && !ok(first))
    return `${head}passed on the second run (flaky)`;
  if (last.exitCode === 0)
    return `${head}passed in ${Math.round((last.durationMs ?? 0) / MS_PER_SECOND)} s`;
  return `${head}failed (exit ${last.exitCode ?? 'none'})`;
}

function outputOf(attempts: Attempt[]): string[] {
  const last = attempts[attempts.length - 1]!;
  if (ok(last) || !last.ran || last.scriptChanged) return [];
  return [
    `output of ${last.checkId} (last ${OUTPUT_SHOWN} characters):`,
    last.outputTail.slice(-OUTPUT_SHOWN),
  ];
}

/** The per-check lines and the failed checks' output, in tier then id order. */
function checkLines(attempts: Attempt[], unresolved: ReadonlySet<string>): string[] {
  const byCheck = new Map<string, Attempt[]>();
  for (const a of [...attempts].sort((x, y) => x.attempt - y.attempt)) {
    byCheck.set(a.checkId, [...(byCheck.get(a.checkId) ?? []), a]);
  }
  const order = (a: Attempt[]) => TIERS.indexOf(a[0]!.tier as (typeof TIERS)[number]);
  const groups = [...byCheck.values()].sort(
    (a, b) => order(a) - order(b) || (a[0]!.checkId < b[0]!.checkId ? -1 : 1),
  );
  const lines = groups.map((g) => lineOf(g, unresolved.has(g[0]!.checkId)));
  return [...lines, ...groups.flatMap(outputOf)];
}

interface Outcome {
  passed: boolean;
  attempts: Attempt[];
  unresolved: ReadonlySet<string>;
  done: string[];
  unmerged: string[];
  escalate: boolean;
  attemptLimit?: number;
}

/** The result text: built from the store's answer and the results only, framed as untrusted. */
function render(run: PlanRunRow, commit: string, o: Outcome): RunPlanRunResult {
  const scope = run.scope === 'wave' ? `wave ${run.wave ?? ''}` : 'plan';
  const lines = [
    `verify ${scope} on ${commit.slice(0, SHORT_COMMIT)}: ${o.passed ? 'passed' : 'failed'}`,
  ];
  if (run.args['no_checks'] === true) lines.push(o.passed ? ZERO_SET : ZERO_OFF);
  lines.push(...checkLines(o.attempts, o.unresolved));
  if (o.done.length > 0) lines.push(`marked done: ${o.done.join(', ')}`);
  if (o.passed && o.unmerged.length > 0) lines.push(`${UNMERGED}${o.unmerged.join(', ')}`);
  if (o.escalate) lines.push(escalateNext(o.attemptLimit ?? PLAN_ATTEMPTS_BEFORE_ESCALATION));
  const text = lines.join('\n');
  const content = frameAgentMessage({
    senderAgentId: run.agentId,
    senderHandle: 'verify',
    hop: 0,
    text,
  });
  return { content, taint: [PLAN_RUN_UNTRUSTED_TAINT] };
}

function attemptOf(r: VerifyResultIn): Attempt {
  return {
    ...{ checkId: r.check_id, attempt: r.attempt, tier: r.tier, ran: r.ran, timedOut: r.timed_out },
    ...{ exitCode: r.exit_code ?? null, durationMs: r.duration_ms ?? null },
    ...{ scriptChanged: r.script_changed, outputTail: r.output_tail ?? '' },
  };
}

/** The user's attempt limit from the store's answer; undefined unless a positive integer. */
function attemptLimitOf(answer: VerifyAnswer): number | undefined {
  const n = answer.attempt_limit;
  return Number.isInteger(n) && n! > 0 ? n : undefined;
}

async function finish(s: Session, results: VerifyResultIn[], unmerged: string[]) {
  const facts = { unmerged_task_ids: unmerged };
  const answer: VerifyAnswer = await s.store.finishVerify(s.run.id, results, facts);
  const unresolved = results.filter((r) => r.script_changed && !SHA256.test(r.script_sha256 ?? ''));
  return render(s.run, s.commit, {
    ...{ passed: answer.run_passed, attempts: results.map(attemptOf) },
    ...{ unresolved: new Set(unresolved.map((r) => r.check_id)), done: answer.done ?? [] },
    ...{ unmerged: answer.unmerged ?? [], escalate: answer.escalate === true },
    attemptLimit: attemptLimitOf(answer),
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
  return finish(s, zero ? [] : await runChecks(s, scope), unmerged);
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
  try {
    return await verifyBound(deps, run, scope, zero);
  } catch (error) {
    if (error instanceof PlanRunStopped) return refuseRun(deps.store, run, error.code);
    throw error;
  }
}

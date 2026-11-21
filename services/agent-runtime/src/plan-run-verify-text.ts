import { PLAN_ATTEMPTS_BEFORE_ESCALATION } from '@magnet/api-contract/plan';
import { PLAN_RUN_UNTRUSTED_TAINT } from '@magnet/runtime-contracts';
import type { RunPlanRunResult } from '@magnet/runtime-contracts';
import { frameAgentMessage } from './agent-message-frame.js';
import { overBudget } from './plan-run-budget.js';
import type { Budget } from './plan-run-budget.js';
import { TIERS } from './plan-run-facts.js';
import type { PlanRunRow, VerifyResultIn } from './plan-run-store.js';

const MS_PER_SECOND = 1000;
const OUTPUT_SHOWN = 1500;
const SHORT_COMMIT = 12;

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
const NOT_RUN_WAVE = 'not run for this wave (no changed file under its paths); it runs at the gate';
const FELL_BACK = ' (its affected command names another script; the full command ran)';
const UNMERGED = 'not marked done - its sub-agent branch is not in the verified commit: ';

/** One attempt as the text shows it. */
export interface Attempt {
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

/** A check's time budget as the text shows it; `limitS` is set when the run's timeout was lowered to it. */
export interface BudgetNote extends Budget {
  limitS?: number;
}

/** What a wave verify adds to the text: the checks it skipped, and those that fell back. */
export interface WaveLines {
  skipped: { id: string; tier: string }[];
  fellBack: ReadonlySet<string>;
}

function ok(a: Attempt): boolean {
  return a.ran && !a.timedOut && a.exitCode === 0 && !a.scriptChanged;
}

const seconds = (ms: number) => Math.round(ms / MS_PER_SECOND);

/** The line of a timed-out check: stopped at its lowered budget timeout, or plainly timed out. */
function timedOutLine(head: string, note?: BudgetNote): string {
  if (note?.limitS === undefined) return `${head}timed out`;
  return `${head}stopped at its time budget (${note.limitS} s; usual ${seconds(note.medianMs)} s)`;
}

/** The line of a passed check; a pass over its budget (check_budget `warn`) names the budget. */
function passedLine(head: string, last: Attempt, note?: BudgetNote): string {
  const line = `${head}passed in ${seconds(last.durationMs ?? 0)} s`;
  if (note === undefined || note.limitS !== undefined || !overBudget(last, note)) return line;
  return `${line} - over its time budget: ${seconds(note.budgetMs)} s (usual ${seconds(note.medianMs)} s)`;
}

function lineOf(attempts: Attempt[], unresolved: boolean, note?: BudgetNote): string {
  const last = attempts[attempts.length - 1]!;
  const first = attempts[0]!;
  const head = `${last.checkId} (${last.tier}): `;
  if (last.scriptChanged) {
    const changed = last.tier === 'setup' ? SETUP_CHANGED : CHANGED;
    return `${head}not run: ${unresolved ? UNRESOLVED : changed}`;
  }
  if (!last.ran) return `${head}not run`;
  if (last.timedOut) return timedOutLine(head, note);
  if (attempts.length > 1 && ok(last) && !ok(first))
    return `${head}passed on the second run (flaky)`;
  if (last.exitCode === 0) return passedLine(head, last, note);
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
function checkLines(
  attempts: Attempt[],
  unresolved: ReadonlySet<string>,
  notes?: ReadonlyMap<string, BudgetNote>,
  wave?: WaveLines,
): string[] {
  const byCheck = new Map<string, Attempt[]>();
  for (const a of [...attempts].sort((x, y) => x.attempt - y.attempt)) {
    byCheck.set(a.checkId, [...(byCheck.get(a.checkId) ?? []), a]);
  }
  const order = (a: Attempt[]) => TIERS.indexOf(a[0]!.tier as (typeof TIERS)[number]);
  const groups = [...byCheck.values()].sort(
    (a, b) => order(a) - order(b) || (a[0]!.checkId < b[0]!.checkId ? -1 : 1),
  );
  const lines = groups.map(
    (g) =>
      lineOf(g, unresolved.has(g[0]!.checkId), notes?.get(g[0]!.checkId)) +
      (wave?.fellBack.has(g[0]!.checkId) === true ? FELL_BACK : ''),
  );
  const skipped = (wave?.skipped ?? []).map((c) => `${c.id} (${c.tier}): ${NOT_RUN_WAVE}`);
  return [...lines, ...skipped, ...groups.flatMap(outputOf)];
}

/** What a run's result text is built from. */
export interface Outcome {
  passed: boolean;
  attempts: Attempt[];
  unresolved: ReadonlySet<string>;
  done: string[];
  unmerged: string[];
  escalate: boolean;
  attemptLimit?: number;
  /** The time budgets this run applied, per check id; unset when none was. */
  notes?: ReadonlyMap<string, BudgetNote>;
  /** The checks a wave verify skipped or ran in full after their affected command; unset: none. */
  wave?: WaveLines;
}

/** The result text: built from the store's answer and the results only, framed as untrusted. */
export function render(run: PlanRunRow, commit: string, o: Outcome): RunPlanRunResult {
  const scope = run.scope === 'wave' ? `wave ${run.wave ?? ''}` : 'plan';
  const lines = [
    `verify ${scope} on ${commit.slice(0, SHORT_COMMIT)}: ${o.passed ? 'passed' : 'failed'}`,
  ];
  if (run.args['no_checks'] === true) lines.push(o.passed ? ZERO_SET : ZERO_OFF);
  lines.push(...checkLines(o.attempts, o.unresolved, o.notes, o.wave));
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

/** One stored result in the shape the text shows. */
export function attemptOf(r: VerifyResultIn): Attempt {
  return {
    ...{ checkId: r.check_id, attempt: r.attempt, tier: r.tier, ran: r.ran, timedOut: r.timed_out },
    ...{ exitCode: r.exit_code ?? null, durationMs: r.duration_ms ?? null },
    ...{ scriptChanged: r.script_changed, outputTail: r.output_tail ?? '' },
  };
}

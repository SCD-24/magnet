import { affectedCommand, changedFilesOf, selectForWave, validBase } from './plan-run-affected.js';
import type { Scope } from './plan-run-facts.js';
import type { ApprovedCheck, PlanRunRow } from './plan-run-store.js';

/** What a wave verify sends and records, when the user's affected-tests setting is on. */
export interface WavePlan {
  /** The checks to run, with their approved text; the skipped ones are not in it. */
  send: Scope;
  /** The same checks, an affected one with its approved command text as the user wrote it. */
  recorded: Scope;
  /** The skipped checks. */
  skipped: ApprovedCheck[];
  /** The command to send for each check that runs its affected command, `{base}` resolved. */
  commands: ReadonlyMap<string, string>;
}

/**
 * The selection of a wave verify: the checks whose paths no changed file lies under are skipped
 * and a check with an affected command runs it, `{base}` resolved here for the VM only. Decided
 * by the stored run's scope; any other scope has no plan.
 * @param run - the stored run row.
 * @param scope - the run's enabled checks.
 * @param changesJson - the `devflow changes` answer of the head.
 * @returns the plan; undefined unless the run's scope is 'wave'.
 * @throws PlanRunStopped `plan_base_invalid` when a check to run has an affected command and the
 *   plan's base is not a full commit sha.
 */
export function planWave(run: PlanRunRow, scope: Scope, changesJson: string): WavePlan | undefined {
  if (run.scope !== 'wave') return undefined;
  const { run: checks, skipped } = selectForWave(scope.checks, changedFilesOf(changesJson));
  const commands = new Map<string, string>();
  for (const c of checks) {
    const command = affectedCommand(c, run.plan.baseSha);
    if (command !== null) commands.set(c.id, command);
  }
  const text = (c: ApprovedCheck) =>
    commands.has(c.id) ? { ...c, command: c.affectedCommand! } : c;
  const send = { ...scope, checks };
  return { send, recorded: { ...scope, checks: checks.map(text) }, skipped, commands };
}

/**
 * Whether a wave run's base is unusable for its checks: the stored scope is 'wave', an enabled
 * non-setup check has an affected command and the plan's base is not a full commit sha. It is
 * decided before the paths select anything, so it is slightly stricter than planWave: a check
 * that its paths would skip counts too.
 * @param run - the stored run row.
 * @param scope - the run's enabled checks.
 * @returns true when the run is to be refused `plan_base_invalid`.
 */
export function baseUnusable(run: PlanRunRow, scope: Scope): boolean {
  if (run.scope !== 'wave' || validBase(run.plan.baseSha)) return false;
  return scope.checks.some(
    (c) => c.tier !== 'setup' && c.affectedCommand !== undefined && c.affectedCommand !== '',
  );
}

/**
 * The checks that ran their affected command and came back with another script than the one
 * approved: their result is dropped and the full command runs instead.
 * @param wave - the run's plan, when it has one.
 * @param found - a check's result, as far as it names a script.
 * @returns those checks, with their approved full command.
 */
export function fallbackOf(
  wave: WavePlan | undefined,
  found: (c: ApprovedCheck) => { scriptChanged: boolean } | undefined,
): ApprovedCheck[] {
  if (wave === undefined) return [];
  return wave.send.checks.filter(
    (c) => wave.commands.has(c.id) && found(c)?.scriptChanged === true,
  );
}

/**
 * The commands the second run of a verify sends: the affected command of each retried check that
 * had one; a fall-back check is not in `retried`, so its full command is sent.
 * @param wave - the run's plan, when it has one.
 * @param retried - the ids of the checks that failed and run again.
 * @returns the commands by check id; none without a plan.
 */
export function retryCommands(
  wave: WavePlan | undefined,
  retried: ReadonlySet<string>,
): ReadonlyMap<string, string> | undefined {
  if (wave === undefined) return undefined;
  return new Map([...wave.commands].filter(([id]) => retried.has(id)));
}

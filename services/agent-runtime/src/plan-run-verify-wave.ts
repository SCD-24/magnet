import { affectedCommand, changedFilesOf, selectForWave, validBase } from './plan-run-affected.js';
import type { Scope } from './plan-run-facts.js';
import type { ApprovedCheck, PlanRunRow } from './plan-run-store.js';

export interface WavePlan {
  send: Scope;
  recorded: Scope;
  skipped: ApprovedCheck[];
  commands: ReadonlyMap<string, string>;
}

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

export function baseUnusable(run: PlanRunRow, scope: Scope): boolean {
  if (run.scope !== 'wave' || validBase(run.plan.baseSha)) return false;
  return scope.checks.some(
    (c) => c.tier !== 'setup' && c.affectedCommand !== undefined && c.affectedCommand !== '',
  );
}

export function fallbackOf(
  wave: WavePlan | undefined,
  found: (c: ApprovedCheck) => { scriptChanged: boolean } | undefined,
): ApprovedCheck[] {
  if (wave === undefined) return [];
  return wave.send.checks.filter(
    (c) => wave.commands.has(c.id) && found(c)?.scriptChanged === true,
  );
}

export function retryCommands(
  wave: WavePlan | undefined,
  retried: ReadonlySet<string>,
): ReadonlyMap<string, string> | undefined {
  if (wave === undefined) return undefined;
  return new Map([...wave.commands].filter(([id]) => retried.has(id)));
}

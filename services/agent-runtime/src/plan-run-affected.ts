import { PLAN_COMMAND_MAX } from '@magnet/api-contract/plan';
import { PlanRunStopped } from './plan-run-facts.js';
import type { ApprovedCheck } from './plan-run-store.js';

const FULL_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const BASE_TOKEN = '{base}';

export interface ChangedFiles {
  files: string[];
  complete: boolean;
}

const INCOMPLETE: ChangedFiles = { files: [], complete: false };

export function changedFilesOf(changesJson: string): ChangedFiles {
  try {
    const parsed: unknown = JSON.parse(changesJson);
    const data = (parsed as { data?: { changed?: unknown; truncated?: unknown } } | null)?.data;
    const list = data?.changed;
    if (!Array.isArray(list) || data?.truncated !== false) return INCOMPLETE;
    const files = list.flatMap((r: { path?: unknown } | null) =>
      typeof r?.path === 'string' ? [r.path] : [],
    );
    return { files, complete: files.length === list.length };
  } catch {
    return INCOMPLETE;
  }
}

export function underPaths(file: string, paths: readonly string[]): boolean {
  return paths.some((p) => file === p || (p.endsWith('/') && file.startsWith(p)));
}

export function selectForWave(
  checks: ApprovedCheck[],
  changed: ChangedFiles,
): { run: ApprovedCheck[]; skipped: ApprovedCheck[] } {
  const none = { run: checks, skipped: [] };
  if (!changed.complete) return none;
  const skip = (c: ApprovedCheck) =>
    c.tier !== 'setup' &&
    c.paths !== undefined &&
    c.paths.length > 0 &&
    !changed.files.some((f) => underPaths(f, c.paths!));
  const run = checks.filter((c) => !skip(c));
  return run.some((c) => c.tier !== 'setup') ? { run, skipped: checks.filter(skip) } : none;
}

export function validBase(baseSha: string | null): baseSha is string {
  return baseSha !== null && FULL_SHA.test(baseSha);
}

export function affectedCommand(check: ApprovedCheck, baseSha: string | null): string | null {
  const template = check.affectedCommand;
  if (template === undefined || template === '') return null;
  if (!validBase(baseSha)) throw new PlanRunStopped('plan_base_invalid');
  const command = template.split(BASE_TOKEN).join(baseSha);
  return command.length > PLAN_COMMAND_MAX ? null : command;
}

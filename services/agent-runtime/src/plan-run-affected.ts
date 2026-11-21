import { PLAN_COMMAND_MAX } from '@magnet/api-contract/plan';
import { PlanRunStopped } from './plan-run-facts.js';
import type { ApprovedCheck } from './plan-run-store.js';

const FULL_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const BASE_TOKEN = '{base}';

/** The files a range changed, and whether the list is all of them. */
export interface ChangedFiles {
  files: string[];
  complete: boolean;
}

const INCOMPLETE: ChangedFiles = { files: [], complete: false };

/**
 * The changed files of the `data` of `devflow changes --machine`. Unparseable, of another shape
 * or cut at the tool's list limit (`truncated`), the list is not complete.
 * @param changesJson - the answer text.
 * @returns the paths and whether they are all of the changed files.
 */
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

/**
 * Whether `file` is one of `paths` or lies under one that ends in '/'.
 * @param file - a changed file.
 * @param paths - a check's path filter.
 * @returns true when it matches.
 */
export function underPaths(file: string, paths: readonly string[]): boolean {
  return paths.some((p) => file === p || (p.endsWith('/') && file.startsWith(p)));
}

/**
 * Split the checks of a wave: a check whose path filter matches no changed file is skipped. Nothing
 * is skipped when the changed list is incomplete, for a check without paths or the setup, or when
 * that would leave no check to run.
 * @param checks - the wave's checks.
 * @param changed - the files changed between the plan's base and the head.
 * @returns the checks to run and the ones skipped.
 */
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

/**
 * Whether `baseSha` is a full lower-case commit sha (40 or 64 hex).
 * @param baseSha - the plan's base commit, when it has one.
 * @returns true when it is.
 */
export function validBase(baseSha: string | null): baseSha is string {
  return baseSha !== null && FULL_SHA.test(baseSha);
}

/**
 * The command the VM is sent for `check` in a wave: its affected command with every `{base}`
 * replaced by the base commit; nothing else is replaced.
 * @param check - the approved check.
 * @param baseSha - the plan's base commit.
 * @returns the command; null when the check has no affected command or the result is too long.
 * @throws PlanRunStopped `plan_base_invalid` when the check has one and `baseSha` is not a full
 *   lower-case commit sha.
 */
export function affectedCommand(check: ApprovedCheck, baseSha: string | null): string | null {
  const template = check.affectedCommand;
  if (template === undefined || template === '') return null;
  if (!validBase(baseSha)) throw new PlanRunStopped('plan_base_invalid');
  const command = template.split(BASE_TOKEN).join(baseSha);
  return command.length > PLAN_COMMAND_MAX ? null : command;
}

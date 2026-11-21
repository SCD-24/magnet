import { createHash } from 'node:crypto';
import { readTestReport } from './plan-report.js';
import type { PlanRunResult, PlanRunStatus } from './plan-run-client.js';
import type { Scope } from './plan-run-facts.js';
import type { ApprovedCheck, VerifyResultIn } from './plan-run-store.js';
import { cleanTail, cleanText } from './plan-run-text.js';

const OUTPUT_SENT = 65536;
const SCRIPT_MAX = 16384;
const INT_MAX = 999_999_999;
/** A SHA-256 hash as 64 lower-case hex characters. */
export const SHA256 = /^[0-9a-f]{64}$/;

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
export function approved(check: ApprovedCheck, r?: PlanRunResult): PlanRunResult | undefined {
  const other =
    r !== undefined && r.ran && !r.scriptChanged && r.scriptSha256 !== check.scriptSha256;
  return other ? { ...r, ran: false, scriptChanged: true } : r;
}

/** One attempt in the store's shape; a check the VM did not report is one that did not run. */
export function resultIn(
  check: ApprovedCheck,
  attempt: number,
  reported?: PlanRunResult,
): VerifyResultIn {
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

/** One attempt of every check of `scope` (and its setup), as the store takes it. */
export function attemptResults(
  scope: Scope,
  status: PlanRunStatus,
  attempt: number,
): VerifyResultIn[] {
  const seen = new Map<string, PlanRunResult>();
  for (const r of status.results) if (!seen.has(r.id)) seen.set(r.id, r);
  const checks = scope.checks.map((c) => resultIn(c, attempt, seen.get(c.id)));
  const { setup } = scope;
  if (setup === undefined || status.setup === undefined) return checks;
  return [resultIn(setup, attempt, status.setup), ...checks];
}

/** Whether a result is a failure that ran its own approved script, so a rerun may settle it. */
export function needsRerun(r: PlanRunResult | undefined): boolean {
  return r !== undefined && r.ran && !r.scriptChanged && (r.timedOut || r.exitCode !== 0);
}

/** A result for a check the VM never reported: it did not run and its script is unresolved. */
export function emptyResult(id: string): PlanRunResult {
  return {
    ...{ id, exitCode: 0, durationMs: 0, outputTail: '', timedOut: false, ran: false },
    ...{ scriptText: '', scriptSha256: '', scriptChanged: true, report: new Uint8Array() },
    reportTruncated: false,
  };
}

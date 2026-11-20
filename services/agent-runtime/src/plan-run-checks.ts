import { createHash } from 'node:crypto';
import { withUserContext } from '@magnet/db';
import {
  PLAN_RESOLVE_MAX_MINUTES,
  PLAN_RUN_FAILED_TEXT,
  PLAN_RUN_UNTRUSTED_TAINT,
} from '@magnet/runtime-contracts';
import type { RunPlanRunResult } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { frameAgentMessage } from './agent-message-frame.js';
import type { PlanRunClient, PlanRunStatus } from './plan-run-client.js';
import { bindingError, cacheSeed, failureText, PlanRunStopped } from './plan-run-facts.js';
import { withBusyRetry } from './plan-run-facts.js';
import { FINISHED, LIVE, pollRun, refuseRun } from './plan-run-poll.js';
import { cleanText, jsonbText } from './plan-run-text.js';
import type { PlanRunRow, PlanRunStore } from './plan-run-store.js';

/** Seconds the VM gives one proposed command to resolve. */
export const PLAN_RESOLVE_CHECK_TIMEOUT_SECONDS = 60;

const MS_PER_MINUTE = 60_000;
const SHORT_COMMIT = 12;
const SCRIPT_MAX = 16384;
const COMMAND_MAX = 1000;
const PROPOSALS_MAX = 32;
const CHECK_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PLAN_CAP = 'plan_cap';
const STORE_CODES: ReadonlySet<string> = new Set([PLAN_CAP, 'plan_invalid', 'plan_run_state']);
const EMPTY_SHA256 = createHash('sha256').update('', 'utf8').digest('hex');

const PROPOSED =
  "they wait for the user's approval on the Plans tab; tell the user and set the plan to needs_user if you cannot go on without them";
const UNBOUND =
  'they name no script (an install command or a known tool), so the user approves their command text only';
const UNRESOLVED =
  'a check command is one simple command of plain words naming a package script, a make target, a just recipe, a script file or a known tool (`devflow script -- <command>` in the repository shows why); fix it and propose it again';
const CAP_TEXT =
  'the repository already has the most proposals the user can be asked to decide; ask the user to decide them in the Plans tab first';
const FILED_TEXT =
  'the proposals of this run were filed; those that wait are on the Plans tab for the user to approve';

/** The answer of runtime.plan_checks_finish: check ids, in the order of the run's proposals. */
export interface ChecksAnswer {
  proposed: string[];
  pending: string[];
  approved: string[];
  rejected: string[];
  script_unresolved: string[];
}

/** One resolved proposal, exactly as runtime.plan_checks_finish accepts it. */
export interface ResolvedCheck {
  id: string;
  script_text: string;
  script_sha256: string;
}

/** The store operations a resolve run uses. */
export interface ChecksStore extends Pick<PlanRunStore, 'startRun' | 'failRun'> {
  finishChecks(runId: string, resolved: ResolvedCheck[]): Promise<ChecksAnswer>;
}

/** What runChecks needs. */
export interface ChecksDeps {
  store: ChecksStore;
  planRuns: PlanRunClient;
  userId: string;
  signal?: AbortSignal;
  heartbeat?: () => void;
}

/** One proposed command of a resolve run. */
interface Proposal {
  id: string;
  command: string;
}

function proposalOf(value: unknown): Proposal | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { id, command } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !CHECK_ID.test(id)) return undefined;
  const long = typeof command !== 'string' || command === '' || command.length > COMMAND_MAX;
  return long || command.includes('\0') ? undefined : { id, command };
}

/** The proposals of the run's args: one to PROPOSALS_MAX with distinct ids; else undefined. */
function proposalsOf(args: unknown): Proposal[] | undefined {
  if (!Array.isArray(args) || args.length === 0 || args.length > PROPOSALS_MAX) return undefined;
  const all = args.map(proposalOf);
  const ok = all.every((p) => p !== undefined);
  return ok && new Set(all.map((p) => p.id)).size === all.length ? all : undefined;
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** What the VM answered for each proposal: its script and hash, or both empty when unresolved. */
function resolvedOf(proposals: Proposal[], status: PlanRunStatus): ResolvedCheck[] {
  const seen = new Map<string, ResolvedCheck>();
  for (const r of status.results) {
    const ok = r.scriptSha256 !== '' && r.scriptText.length <= SCRIPT_MAX;
    const clean = cleanText(r.scriptText) === r.scriptText;
    if (ok && clean && sha256(r.scriptText) === r.scriptSha256 && !seen.has(r.id)) {
      seen.set(r.id, { id: r.id, script_text: r.scriptText, script_sha256: r.scriptSha256 });
    }
  }
  const none = (id: string) => ({ id, script_text: '', script_sha256: '' });
  return proposals.map((p) => seen.get(p.id) ?? none(p.id));
}

/** The result text: ids and fixed sentences only, framed as untrusted. */
function render(run: PlanRunRow, commit: string, a: ChecksAnswer, resolved: ResolvedCheck[]) {
  const unbound = resolved.filter((r) => r.script_sha256 === EMPTY_SHA256).map((r) => r.id);
  const filed = new Set([...a.proposed, ...a.pending]);
  const named = unbound.filter((id) => filed.has(id));
  const line = (head: string, ids: string[], tail = '') =>
    ids.length === 0 ? [] : [`${head}: ${ids.join(', ')}${tail}`];
  const lost = a.script_unresolved.join(', ');
  const lines = [
    `plan checks on ${commit.slice(0, SHORT_COMMIT)}:`,
    ...line('proposed', a.proposed, ` - ${PROPOSED}`),
    ...line('already approved', a.approved),
    ...line('already waiting', a.pending),
    ...line('rejected before, not proposed again', a.rejected),
    ...(named.length === 0 ? [] : [`nothing binds ${named.join(', ')}: ${UNBOUND}`]),
    ...(lost === ''
      ? []
      : [`not proposed - magnet could not resolve what ${lost} run: ${UNRESOLVED}`]),
  ];
  const text = lines.join('\n');
  const content = frameAgentMessage({
    ...{ senderAgentId: run.agentId, senderHandle: 'checks', hop: 0, text },
  });
  return { content, taint: [PLAN_RUN_UNTRUSTED_TAINT] };
}

/** A finished run's result: the proposals were filed when it passed; no text is rebuilt. */
function finished(run: PlanRunRow): RunPlanRunResult {
  if (run.state === 'passed') return { content: FILED_TEXT, taint: [] };
  return { content: failureText(run.error), taint: [], isError: true };
}

function startRequest(deps: ChecksDeps, run: PlanRunRow, proposals: Proposal[], commit: string) {
  const seed = cacheSeed({ repoKey: run.plan.repoKey, depsHash: '', head: commit, setupHash: '' });
  return {
    ...{ userId: deps.userId, agentId: run.agentId, runId: run.id, repoPath: run.repoPath ?? '' },
    commitSha: commit,
    checks: proposals.map((p) => ({
      ...{ id: p.id, command: p.command, timeoutS: PLAN_RESOLVE_CHECK_TIMEOUT_SECONDS },
      ...{ expectedScriptSha256: '', reportPath: '' },
    })),
    ...{ cacheSeed: seed, resolveOnly: true },
  };
}

/** The binding: the folder is the plan's repository; returns the branch head. */
async function boundHead(deps: ChecksDeps, run: PlanRunRow, deadline: number): Promise<string> {
  const request = {
    ...{ userId: deps.userId, agentId: run.agentId, repoPath: run.repoPath ?? '' },
    ...{ branch: run.plan.branch ?? '', baseSha: '', baseRef: '', ancestorShas: [] },
    ...{ wantChanges: false, wantSecrets: false },
  };
  const facts = await withBusyRetry(() => deps.planRuns.repoFacts(request), deadline, deps.signal);
  const error = bindingError(run, facts);
  if (error !== '') throw new PlanRunStopped(error);
  return facts.headSha;
}

/** Bind the run, resolve every proposal in the VM, file the answers, report what waits. */
async function resolveBound(deps: ChecksDeps, run: PlanRunRow, proposals: Proposal[]) {
  const budget = PLAN_RESOLVE_MAX_MINUTES * MS_PER_MINUTE;
  const head = await boundHead(deps, run, (run.startedAt?.getTime() ?? Date.now()) + budget);
  const started = await deps.store.startRun(run.id, head);
  const deadline = started.startedAt.getTime() + budget;
  const request = startRequest(deps, run, proposals, started.commit);
  await withBusyRetry(() => deps.planRuns.start(request), deadline, deps.signal);
  const status = await pollRun({ ...deps, agentId: run.agentId, deadline }, run.id);
  const resolved = resolvedOf(proposals, status);
  const answer = await deps.store.finishChecks(run.id, resolved);
  return render(run, started.commit, answer, resolved);
}

/**
 * Run a resolve run: prove the binding, read the script each proposed command names in the VM
 * (nothing is run, and a VM on an older image runs nothing), file the proposals through the
 * store and tell the lead which checks wait, are approved or were rejected before. A command
 * the VM could not resolve is filed as unresolved and named; the run still passes. Safe to call
 * again after a crash at any point.
 * @param deps - the store, the VM client, the user, cancellation and heartbeat.
 * @param run - the run and its plan; its args hold the validated proposals.
 * @returns the tool result: framed as untrusted when proposals are reported, a plain refusal else.
 */
export async function runChecks(deps: ChecksDeps, run: PlanRunRow): Promise<RunPlanRunResult> {
  if (FINISHED.has(run.state)) return finished(run);
  if (!LIVE.has(run.state)) return { content: PLAN_RUN_FAILED_TEXT, taint: [], isError: true };
  const proposals = proposalsOf(run.args);
  if (proposals === undefined) return refuseRun(deps.store, run, 'invalid');
  try {
    return await resolveBound(deps, run, proposals);
  } catch (error) {
    if (!(error instanceof PlanRunStopped)) throw error;
    const text = error.code === PLAN_CAP ? CAP_TEXT : undefined;
    return refuseRun(deps.store, run, error.code, text);
  }
}

/**
 * The finishChecks of one user: runtime.plan_checks_finish through a user-scoped transaction
 * with parameterised SQL. A refusal of the function (its message is one fixed code) is thrown as
 * PlanRunStopped so the run fails with it; any other error is thrown as it is.
 * @param pool - the runtime's pool.
 * @param userId - the tenant.
 * @returns the store operation.
 */
export function planChecksFinisher(pool: pg.Pool, userId: string): ChecksStore['finishChecks'] {
  return async (runId, resolved) => {
    const sql = 'SELECT runtime.plan_checks_finish($1, $2::jsonb) AS r';
    try {
      const rows = await withUserContext(
        pool,
        userId,
        async (c) => (await c.query<{ r: ChecksAnswer }>(sql, [runId, jsonbText(resolved)])).rows,
      );
      if (rows[0] === undefined) throw new Error('plan_checks_finish: no answer');
      return rows[0].r;
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (STORE_CODES.has(message)) throw new PlanRunStopped(message);
      throw error;
    }
  };
}

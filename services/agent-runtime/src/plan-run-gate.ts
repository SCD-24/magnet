import { PLAN_RUN_FAILED_TEXT } from '@magnet/runtime-contracts';
import type { RunPlanRunResult } from '@magnet/runtime-contracts';
import type { PlanRunClient, RepoFacts } from './plan-run-client.js';
import { bindingError, failureText, PlanRunStopped, withBusyRetry } from './plan-run-facts.js';
import { gateFacts, UNPROVEN_FACTS } from './plan-run-gate-facts.js';
import { GATE_NOT_OPEN_TEXT, gateText } from './plan-run-gate-text.js';
import { FINISHED, LIVE, refuseRun } from './plan-run-poll.js';
import type { GateFacts, GateFinish, PlanRunRow, PlanRunStore } from './plan-run-store.js';

const MS_PER_MINUTE = 60_000;
/** The refusals of runtime.plan_gate_finish the run fails with. */
const STORE_CODES: ReadonlySet<string> = new Set([
  'plan_invalid',
  'plan_run_state',
  'plan_run_unknown',
]);
const OWN_SENTENCES: ReadonlyMap<string, string> = new Map([
  ['plan_not_open', GATE_NOT_OPEN_TEXT],
  [
    'plan_repo_mismatch',
    "repo_path is not the repository of this plan; ship again from the plan's repository",
  ],
]);

/** What runGate needs. */
export interface GateDeps {
  store: PlanRunStore;
  planRuns: PlanRunClient;
  userId: string;
  maxMinutes: number;
  signal?: AbortSignal;
  heartbeat?: () => void;
}

/**
 * The text of a gate run that failed with `code`: the fixed sentence of the code, told to ship
 * rather than verify again.
 * @param code - the run's error code.
 * @returns the text; never anything the VM sent.
 */
export function gateFailureText(code: string | null): string {
  const own = code === null ? undefined : OWN_SENTENCES.get(code);
  return own ?? failureText(code).replaceAll('verify again', 'ship again');
}

/** Read the facts of the plan branch's head in one RepoFacts call and prove the binding. */
async function boundFacts(deps: GateDeps, run: PlanRunRow, deadline: number): Promise<RepoFacts> {
  const request = {
    ...{ userId: deps.userId, agentId: run.agentId, repoPath: run.repoPath ?? '' },
    ...{ branch: run.plan.branch ?? '', baseSha: run.plan.baseSha ?? '' },
    ...{ baseRef: run.plan.baseRef ?? '', wantChanges: true, wantSecrets: true, ancestorShas: [] },
  };
  const facts = await withBusyRetry(() => deps.planRuns.repoFacts(request), deadline, deps.signal);
  const error = bindingError(run, facts);
  if (error !== '') throw new PlanRunStopped(error);
  return facts;
}

async function finishGate(store: PlanRunStore, runId: string, facts: GateFacts) {
  try {
    return await store.finishGate(runId, facts);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (STORE_CODES.has(message)) throw new PlanRunStopped(message);
    throw error;
  }
}

/** Bind the run, start it at the head read (or its stored commit), let the store compute it. */
async function gateBound(deps: GateDeps, run: PlanRunRow): Promise<GateFinish> {
  const budget = deps.maxMinutes * MS_PER_MINUTE;
  const facts = await boundFacts(deps, run, (run.startedAt?.getTime() ?? Date.now()) + budget);
  const started = await deps.store.startRun(run.id, facts.headSha);
  // Facts read again on a retry prove nothing about the stored commit: the gate cannot pass.
  const proven = started.commit === facts.headSha;
  const sent = proven ? gateFacts(facts, run.plan.baseSha !== null) : UNPROVEN_FACTS;
  return finishGate(deps.store, run.id, sent);
}

/** A finished run's result, rebuilt from the plan's stored gate of the run's commit. */
async function rebuild(deps: GateDeps, run: PlanRunRow): Promise<RunPlanRunResult> {
  const computed = run.state !== 'lost' && run.error === null && run.commitSha !== null;
  const stored = computed ? await deps.store.storedGate(run.plan.id) : undefined;
  if (stored === undefined || stored.gate.commit !== run.commitSha) {
    return { content: gateFailureText(run.error), taint: [], isError: true };
  }
  return gateText(run.agentId, { ...stored, ready: run.state === 'passed' });
}

/**
 * Run a gate run: prove the binding, read the facts of the plan branch's head in the VM (its
 * change and secret scans against the plan base), let the store compute the gate's clauses and
 * tell the lead each one and what to do next. A foreign origin computes nothing. A finished run
 * returns its result rebuilt from the stored gate. Safe to call again after a crash at any point.
 * @param deps - the store, the VM client, the user, the run budget, cancellation and heartbeat.
 * @param run - the run and its plan.
 * @returns the tool result: framed as untrusted when a gate is reported, a plain refusal else.
 */
export async function runGate(deps: GateDeps, run: PlanRunRow): Promise<RunPlanRunResult> {
  if (FINISHED.has(run.state)) return rebuild(deps, run);
  if (!LIVE.has(run.state)) return { content: PLAN_RUN_FAILED_TEXT, taint: [], isError: true };
  try {
    return gateText(run.agentId, await gateBound(deps, run));
  } catch (error) {
    if (!(error instanceof PlanRunStopped)) throw error;
    return refuseRun(deps.store, run, error.code, gateFailureText(error.code));
  }
}

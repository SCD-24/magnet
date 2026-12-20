import { PLAN_RUN_FAILED_TEXT } from '@magnet/runtime-contracts';
import type { RunPlanRunResult } from '@magnet/runtime-contracts';
import type { PlanRunClient, RepoFacts } from './plan-run-client.js';
import { bindingError, failureText, PlanRunStopped, withBusyRetry } from './plan-run-facts.js';
import { gateFacts, UNPROVEN_FACTS } from './plan-run-gate-facts.js';
import { GATE_NOT_OPEN_TEXT, gateText } from './plan-run-gate-text.js';
import { FINISHED, LIVE, refuseRun } from './plan-run-poll.js';
import type { GateFacts, GateFinish, PlanRunRow, PlanRunStore } from './plan-run-store.js';

const MS_PER_MINUTE = 60_000;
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

export interface GateDeps {
  store: PlanRunStore;
  planRuns: PlanRunClient;
  userId: string;
  maxMinutes: number;
  signal?: AbortSignal;
  heartbeat?: () => void;
}

export function gateFailureText(code: string | null): string {
  const own = code === null ? undefined : OWN_SENTENCES.get(code);
  return own ?? failureText(code).replaceAll('verify again', 'ship again');
}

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

async function gateBound(deps: GateDeps, run: PlanRunRow): Promise<GateFinish> {
  const budget = deps.maxMinutes * MS_PER_MINUTE;
  const facts = await boundFacts(deps, run, (run.startedAt?.getTime() ?? Date.now()) + budget);
  const started = await deps.store.startRun(run.id, facts.headSha);
  const proven = started.commit === facts.headSha;
  const sent = proven ? gateFacts(facts, run.plan.baseSha !== null) : UNPROVEN_FACTS;
  return finishGate(deps.store, run.id, sent);
}

async function rebuild(deps: GateDeps, run: PlanRunRow): Promise<RunPlanRunResult> {
  const computed = run.state !== 'lost' && run.error === null && run.commitSha !== null;
  const stored = computed ? await deps.store.storedGate(run.plan.id) : undefined;
  if (stored === undefined || stored.gate.commit !== run.commitSha) {
    return { content: gateFailureText(run.error), taint: [], isError: true };
  }
  return gateText(run.agentId, { ...stored, ready: run.state === 'passed' });
}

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

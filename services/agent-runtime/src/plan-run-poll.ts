import type { RunPlanRunResult } from '@magnet/runtime-contracts';
import { PlanRunBusy, PlanRunRefused } from './plan-run-client.js';
import type { PlanRunClient, PlanRunStatus } from './plan-run-client.js';
import { failureText, PlanRunStopped, sleep } from './plan-run-facts.js';
import type { PlanRunRow, PlanRunStore } from './plan-run-store.js';

/** Seconds between two GetVerifyRun polls. */
export const PLAN_RUN_POLL_SECONDS = 5;

const MS_PER_SECOND = 1000;
/** Milliseconds between two GetVerifyRun polls. */
export const POLL_MS = PLAN_RUN_POLL_SECONDS * MS_PER_SECOND;
const ERROR_CODE = /^[a-z_]{1,40}$/;
const FINAL: ReadonlySet<string> = new Set(['done', 'lost', 'unknown']);

/** The run states in which a run is still live. */
export const LIVE: ReadonlySet<string> = new Set(['requested', 'running']);
/** The run states in which a run is over. */
export const FINISHED: ReadonlySet<string> = new Set(['passed', 'failed', 'lost']);

/** What the poll loop needs. */
export interface PollDeps {
  planRuns: PlanRunClient;
  userId: string;
  agentId: string;
  /** Epoch ms the run must end by. */
  deadline: number;
  signal?: AbortSignal;
  heartbeat?: () => void;
}

async function getStatus(p: PollDeps, runId: string): Promise<PlanRunStatus | undefined> {
  try {
    return await p.planRuns.get({ userId: p.userId, agentId: p.agentId, runId });
  } catch (error) {
    if (error instanceof PlanRunRefused) throw new PlanRunStopped(error.code);
    if (error instanceof PlanRunBusy) return undefined;
    throw error;
  }
}

/** The daemon's final status; the run's error code (PlanRunStopped) for anything but a result. */
function finalStatus(status: PlanRunStatus): PlanRunStatus {
  if (status.state !== 'done') throw new PlanRunStopped('vm_lost');
  if (status.error === '' || status.error === 'setup_script_changed') return status;
  throw new PlanRunStopped(ERROR_CODE.test(status.error) ? status.error : 'verify_failed');
}

/**
 * Poll every PLAN_RUN_POLL_SECONDS, heartbeating, until the daemon run ends or the deadline
 * does; a run still going then is stopped (best effort) and PlanRunStopped('timed_out') thrown.
 * @param p - the VM client, the caller, the deadline, cancellation and heartbeat.
 * @param runId - the daemon run.
 * @returns the daemon's final status; PlanRunStopped with the run's error code otherwise.
 */
export async function pollRun(p: PollDeps, runId: string): Promise<PlanRunStatus> {
  for (;;) {
    const status = await getStatus(p, runId);
    p.heartbeat?.();
    if (status !== undefined && FINAL.has(status.state)) return finalStatus(status);
    if (Date.now() + POLL_MS > p.deadline) {
      await p.planRuns.stop({ userId: p.userId, agentId: p.agentId, runId }).catch(() => {});
      throw new PlanRunStopped('timed_out');
    }
    await sleep(POLL_MS, p.signal);
  }
}

/**
 * Fail the run with `code` (lost when the VM lost it, else failed) and return the refusal result.
 * @param store - the store that fails runs.
 * @param run - the run.
 * @param code - the run's error code.
 * @param text - the sentence to show; the fixed sentence of the code by default.
 * @returns the error result; never anything the VM sent.
 */
export async function refuseRun(
  store: Pick<PlanRunStore, 'failRun'>,
  run: PlanRunRow,
  code: string,
  text: string = failureText(code),
): Promise<RunPlanRunResult> {
  await store.failRun(run.id, code === 'vm_lost' ? 'lost' : 'failed', code);
  return { content: text, taint: [], isError: true };
}

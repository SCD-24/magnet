import type { RunPlanRunResult } from '@magnet/runtime-contracts';
import { PlanRunBusy, PlanRunRefused } from './plan-run-client.js';
import type { PlanRunClient, PlanRunStatus } from './plan-run-client.js';
import { failureText, PlanRunStopped, sleep } from './plan-run-facts.js';
import type { PlanRunRow, PlanRunStore } from './plan-run-store.js';

export const PLAN_RUN_POLL_SECONDS = 5;

const MS_PER_SECOND = 1000;
export const POLL_MS = PLAN_RUN_POLL_SECONDS * MS_PER_SECOND;
const ERROR_CODE = /^[a-z_]{1,40}$/;
const FINAL: ReadonlySet<string> = new Set(['done', 'lost', 'unknown']);

export const LIVE: ReadonlySet<string> = new Set(['requested', 'running']);
export const FINISHED: ReadonlySet<string> = new Set(['passed', 'failed', 'lost']);

export interface PollDeps {
  planRuns: PlanRunClient;
  userId: string;
  agentId: string;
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

function finalStatus(status: PlanRunStatus): PlanRunStatus {
  if (status.state !== 'done') throw new PlanRunStopped('vm_lost');
  if (status.error === '' || status.error === 'setup_script_changed') return status;
  throw new PlanRunStopped(ERROR_CODE.test(status.error) ? status.error : 'verify_failed');
}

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

export async function refuseRun(
  store: Pick<PlanRunStore, 'failRun'>,
  run: PlanRunRow,
  code: string,
  text: string = failureText(code),
): Promise<RunPlanRunResult> {
  await store.failRun(run.id, code === 'vm_lost' ? 'lost' : 'failed', code);
  return { content: text, taint: [], isError: true };
}

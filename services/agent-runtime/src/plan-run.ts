import { PLAN_RUN_FAILED_TEXT, PLAN_RUN_TICK_SECONDS } from '@magnet/runtime-contracts';
import type {
  FailPlanRunInput,
  RunPlanRunInput,
  RunPlanRunResult,
} from '@magnet/runtime-contracts';
import { CancelledFailure } from '@temporalio/activity';
import type pg from 'pg';
import type { PlanRunClient } from './plan-run-client.js';
import { planChecksFinisher, runChecks } from './plan-run-checks.js';
import { runGate } from './plan-run-gate.js';
import { planRunStore } from './plan-run-store.js';
import type { PlanRunRow, PlanRunStore } from './plan-run-store.js';
import { runVerify } from './plan-run-verify.js';

const MS_PER_SECOND = 1000;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const ERROR_PREFIX = /^[a-z_]{1,40}/;
const LIVE: ReadonlySet<string> = new Set(['requested', 'running']);
/** The run kinds this runtime runs. */
const KINDS: ReadonlySet<string> = new Set(['verify', 'resolve', 'gate']);

/** The part of the activity context a plan run uses. */
export interface PlanRunActivityContext {
  heartbeat(): void;
  cancellationSignal: AbortSignal;
}

/** Receives a plan run's unexpected errors; never a command, path, output or report. */
export interface PlanRunLogger {
  warn(obj: object, msg: string): void;
}

/** What the plan-run activities need. */
export interface PlanRunDeps {
  pool: pg.Pool;
  /** The VM client; unset (NATIVE_DEVELOPMENT off or no COMPUTER_URL) fails every run. */
  planRuns?: PlanRunClient;
  /** PLAN_RUN_MAX_MINUTES. */
  maxMinutes: number;
  logger?: PlanRunLogger;
  /** The running activity's context; unset runs without heartbeats or cancellation. */
  activity?: () => PlanRunActivityContext | undefined;
}

const FAILED: RunPlanRunResult = { content: PLAN_RUN_FAILED_TEXT, taint: [], isError: true };

/**
 * Run `fn`, heartbeating every PLAN_RUN_TICK_SECONDS on a timer that is cleared when it ends.
 * @param ctx - the activity context, when there is one.
 * @param fn - the whole activity.
 * @returns what `fn` returns.
 */
export async function withHeartbeat<T>(
  ctx: PlanRunActivityContext | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (ctx === undefined) return fn();
  const timer = setInterval(() => ctx.heartbeat(), PLAN_RUN_TICK_SECONDS * MS_PER_SECOND);
  try {
    ctx.heartbeat();
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

/** Stop the run's daemon runs, best effort. */
async function stopDaemonRuns(planRuns: PlanRunClient, userId: string, run: PlanRunRow) {
  const ids = run.rerunId === null ? [run.id] : [run.id, run.rerunId];
  const stops = ids.map((runId) => planRuns.stop({ userId, agentId: run.agentId, runId }));
  await Promise.allSettled(stops);
}

/** The CancelledFailure message the worker gives when it shuts down; the run is retried. */
const WORKER_SHUTDOWN = 'WORKER_SHUTDOWN';

/** Whether the abort is a real cancellation: not a worker shutdown, whose retry resumes the run. */
function isRealCancel(signal: AbortSignal): boolean {
  const { reason } = signal;
  return reason instanceof CancelledFailure && reason.message !== WORKER_SHUTDOWN;
}

/** Rejects when the activity is cancelled; never settles otherwise. */
function cancelled(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason as Error);
    signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
  });
}

interface Running {
  deps: PlanRunDeps;
  planRuns: PlanRunClient;
  store: PlanRunStore;
  userId: string;
  run: PlanRunRow;
}

/**
 * The run's work: a resolve run files proposals, a gate run computes the ship gate, a verify run
 * runs the approved checks.
 */
function startWork(r: Running, ctx: PlanRunActivityContext | undefined) {
  const { deps, planRuns, store, userId, run } = r;
  const signal = ctx?.cancellationSignal;
  const heartbeat = ctx === undefined ? {} : { heartbeat: () => ctx.heartbeat() };
  const common = { planRuns, userId, ...heartbeat, signal };
  if (run.kind === 'resolve') {
    const checks = { ...store, finishChecks: planChecksFinisher(deps.pool, userId) };
    return runChecks({ ...common, store: checks }, run);
  }
  if (run.kind === 'gate') return runGate({ ...common, store, maxMinutes: deps.maxMinutes }, run);
  const { pool, logger } = deps;
  return runVerify({ ...common, store, maxMinutes: deps.maxMinutes, pool, logger }, run);
}

/** The run's work, raced against cancellation: a cancelled run is stopped, failed lost, rethrown. */
async function runOrCancel(r: Running, ctx: PlanRunActivityContext | undefined) {
  const { planRuns, store, userId, run } = r;
  const signal = ctx?.cancellationSignal;
  const work = startWork(r, ctx);
  if (signal === undefined) return work;
  try {
    return await Promise.race([work, cancelled(signal)]);
  } catch (error) {
    work.catch(() => {});
    if (!signal.aborted || !isRealCancel(signal)) throw error;
    await stopDaemonRuns(planRuns, userId, run);
    await store.failRun(run.id, 'lost', 'cancelled');
    throw error;
  }
}

function owned(run: PlanRunRow | undefined, input: RunPlanRunInput): run is PlanRunRow {
  if (run === undefined) return false;
  const agent = input.parentAgentId;
  return (
    run.agentId === agent && run.plan.agentId === agent && run.requestedTaskId === input.taskId
  );
}

async function dispatch(deps: PlanRunDeps, input: RunPlanRunInput, ctx?: PlanRunActivityContext) {
  if (!ULID.test(input.userId) || !ULID.test(input.runId)) return FAILED;
  const store = planRunStore(deps.pool, input.userId);
  const run = await store.loadRun(input.runId);
  if (!owned(run, input)) return FAILED;
  if (deps.planRuns === undefined) {
    await store.failRun(run.id, 'failed', 'unavailable');
    return FAILED;
  }
  if (!KINDS.has(run.kind)) {
    await store.failRun(run.id, 'failed', 'kind_unavailable');
    return FAILED;
  }
  const running = { deps, planRuns: deps.planRuns, store, userId: input.userId, run };
  return runOrCancel(running, ctx);
}

/**
 * Build the runPlanRun activity: run one requested plan run of the caller's plan in the VM and
 * record its outcome through the store's functions. Another user's run, another agent's run or
 * plan, and a run another task requested get the failure text and nothing is written. An
 * unexpected error is logged by name only and rethrown, so Temporal retries the activity.
 * @param deps - pool, VM client, run budget, logger and activity context.
 * @returns the activity.
 */
export function createRunPlanRun(
  deps: PlanRunDeps,
): (input: RunPlanRunInput) => Promise<RunPlanRunResult> {
  return async (input) => {
    const ctx = deps.activity?.();
    try {
      return await withHeartbeat(ctx, () => dispatch(deps, input, ctx));
    } catch (error) {
      const name = error instanceof Error ? error.name : 'unknown';
      deps.logger?.warn(
        { event: 'plan_run.error', runId: input.runId, error: name },
        'plan run failed',
      );
      throw error;
    }
  };
}

/**
 * Build the failPlanRun activity the workflow runs after the last failed attempt: a run of that
 * user that is still requested or running fails lost with the error (its leading [a-z_]
 * characters, at most 40) and its daemon runs are stopped, best effort; a finished or unknown
 * run is left alone.
 * @param deps - pool and VM client.
 * @returns the activity.
 */
export function createFailPlanRun(
  deps: Pick<PlanRunDeps, 'pool' | 'planRuns'>,
): (input: FailPlanRunInput) => Promise<void> {
  return async (input) => {
    if (!ULID.test(input.userId) || !ULID.test(input.runId)) return;
    const store = planRunStore(deps.pool, input.userId);
    const run = await store.loadRun(input.runId);
    if (run === undefined || !LIVE.has(run.state)) return;
    await store.failRun(run.id, 'lost', ERROR_PREFIX.exec(input.error)?.[0] ?? 'failed');
    if (deps.planRuns !== undefined) await stopDaemonRuns(deps.planRuns, input.userId, run);
  };
}

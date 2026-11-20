import { PLAN_RUN_FAILED_TEXT, PLAN_RUN_TICK_SECONDS } from '@magnet/runtime-contracts';
import { CancelledFailure } from '@temporalio/activity';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanRunClient } from './plan-run-client.js';
import type { PlanRunRow } from './plan-run-store.js';
import { createFailPlanRun, createRunPlanRun, withHeartbeat } from './plan-run.js';

const store = vi.hoisted(() => ({
  loadRun: vi.fn(),
  failRun: vi.fn(),
}));
const verify = vi.hoisted(() => ({ runVerify: vi.fn() }));
const gate = vi.hoisted(() => ({ runGate: vi.fn() }));
vi.mock('./plan-run-store.js', () => ({ planRunStore: vi.fn(() => store) }));
vi.mock('./plan-run-verify.js', () => verify);
vi.mock('./plan-run-gate.js', () => gate);

const USER = '01HZZZZZZZZZZZZZZZZZZZZZZ1';
const AGENT = '01HZZZZZZZZZZZZZZZZZZZZZZA';
const RUN = '01HZZZZZZZZZZZZZZZZZZZZZZR';
const RERUN = '01HZZZZZZZZZZZZZZZZZZZZZZS';
const TASK = '01HZZZZZZZZZZZZZZZZZZZZZZT';
const FAILED = { content: PLAN_RUN_FAILED_TEXT, taint: [], isError: true };
const TICK_MS = PLAN_RUN_TICK_SECONDS * 1000;

const row = (extra: Partial<PlanRunRow> = {}): PlanRunRow => ({
  ...{ id: RUN, agentId: AGENT, kind: 'verify', scope: 'wave', wave: 1, repoPath: '~/code/app' },
  ...{ commitSha: null, rerunId: RERUN, state: 'requested', error: null, args: {} },
  ...{ requestedTaskId: TASK, taskIds: [], startedAt: null },
  plan: {
    ...{ id: '01HZZZZZZZZZZZZZZZZZZZZZZP', agentId: AGENT, repoKey: 'git.example.org/team/app' },
    ...{ branch: 'feat/x', baseSha: null, baseRef: null, status: 'open' },
  },
  ...extra,
});

const input = { userId: USER, taskId: TASK, parentAgentId: AGENT, runId: RUN };
const pool = {} as pg.Pool;
const client = () =>
  ({
    repoFacts: vi.fn(),
    start: vi.fn(),
    get: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
  }) as unknown as PlanRunClient & { stop: ReturnType<typeof vi.fn> };

beforeEach(() => {
  store.loadRun.mockReset().mockResolvedValue(row());
  store.failRun.mockReset().mockResolvedValue(undefined);
  verify.runVerify.mockReset().mockResolvedValue({ content: 'framed', taint: ['web'] });
  gate.runGate.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('runPlanRun', () => {
  it('runs a verify run of the caller and returns its result', async () => {
    const planRuns = client();
    const run = createRunPlanRun({ pool, planRuns, maxMinutes: 120 });
    expect(await run(input)).toEqual({ content: 'framed', taint: ['web'] });
    expect(verify.runVerify).toHaveBeenCalledWith(
      expect.objectContaining({ planRuns, userId: USER, maxMinutes: 120 }),
      row(),
    );
  });

  it.each([
    ['no run', undefined],
    ['a run of another agent', row({ agentId: 'X'.repeat(26) })],
    ['a plan of another agent', row({ plan: { ...row().plan, agentId: 'X'.repeat(26) } })],
    ['a run another task requested', row({ requestedTaskId: 'Y'.repeat(26) })],
  ])('refuses %s and writes nothing', async (_name, loaded) => {
    store.loadRun.mockResolvedValue(loaded);
    const run = createRunPlanRun({ pool, planRuns: client(), maxMinutes: 120 });
    expect(await run(input)).toEqual(FAILED);
    expect(store.failRun).not.toHaveBeenCalled();
    expect(verify.runVerify).not.toHaveBeenCalled();
  });

  it('refuses ids that are not ULIDs without reading anything', async () => {
    const run = createRunPlanRun({ pool, planRuns: client(), maxMinutes: 120 });
    expect(await run({ ...input, runId: "1' OR '1'='1" })).toEqual(FAILED);
    expect(store.loadRun).not.toHaveBeenCalled();
  });

  it('fails the run when no VM client is wired', async () => {
    const run = createRunPlanRun({ pool, maxMinutes: 120 });
    expect(await run(input)).toEqual(FAILED);
    expect(store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'unavailable');
  });

  it('fails a run of a kind this runtime does not run', async () => {
    store.loadRun.mockResolvedValue(row({ kind: 'deploy' }));
    const run = createRunPlanRun({ pool, planRuns: client(), maxMinutes: 120 });
    expect(await run(input)).toEqual(FAILED);
    expect(store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'kind_unavailable');
    expect(verify.runVerify).not.toHaveBeenCalled();
    expect(gate.runGate).not.toHaveBeenCalled();
  });

  it('runs a gate run through the gate and returns its result', async () => {
    store.loadRun.mockResolvedValue(row({ kind: 'gate' }));
    gate.runGate.mockResolvedValue({ content: 'gate', taint: ['web'] });
    const planRuns = client();
    const run = createRunPlanRun({ pool, planRuns, maxMinutes: 120 });
    expect(await run(input)).toEqual({ content: 'gate', taint: ['web'] });
    expect(gate.runGate).toHaveBeenCalledWith(
      expect.objectContaining({ planRuns, userId: USER, maxMinutes: 120, store }),
      row({ kind: 'gate' }),
    );
    expect(verify.runVerify).not.toHaveBeenCalled();
    expect(store.failRun).not.toHaveBeenCalled();
  });

  it('logs an unexpected error by name only and rethrows it', async () => {
    const boom = new TypeError('secret path ~/code/app and its output');
    verify.runVerify.mockRejectedValue(boom);
    const warn = vi.fn();
    const run = createRunPlanRun({ pool, planRuns: client(), maxMinutes: 120, logger: { warn } });
    await expect(run(input)).rejects.toBe(boom);
    expect(warn).toHaveBeenCalledWith(
      { event: 'plan_run.error', runId: RUN, error: 'TypeError' },
      'plan run failed',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('~/code');
  });

  it('heartbeats on a timer while the VM is still answering, and stops when done', async () => {
    vi.useFakeTimers();
    let finish: (v: unknown) => void = () => {};
    verify.runVerify.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const heartbeat = vi.fn();
    const ctx = { heartbeat, cancellationSignal: new AbortController().signal };
    const run = createRunPlanRun({
      pool,
      planRuns: client(),
      maxMinutes: 120,
      activity: () => ctx,
    });
    const pending = run(input);
    await vi.advanceTimersByTimeAsync(3 * TICK_MS);
    expect(heartbeat).toHaveBeenCalledTimes(4);
    finish({ content: 'framed', taint: ['web'] });
    await pending;
    await vi.advanceTimersByTimeAsync(3 * TICK_MS);
    expect(heartbeat).toHaveBeenCalledTimes(4);
  });

  it('stops the daemon runs and fails the run lost when it is cancelled', async () => {
    verify.runVerify.mockReturnValue(new Promise(() => {}));
    const abort = new AbortController();
    const ctx = { heartbeat: vi.fn(), cancellationSignal: abort.signal };
    const planRuns = client();
    const run = createRunPlanRun({ pool, planRuns, maxMinutes: 120, activity: () => ctx });
    const pending = run(input);
    const cancel = new CancelledFailure('CANCELLED');
    abort.abort(cancel);
    await expect(pending).rejects.toBe(cancel);
    expect(planRuns.stop).toHaveBeenCalledWith({ userId: USER, agentId: AGENT, runId: RUN });
    expect(planRuns.stop).toHaveBeenCalledWith({ userId: USER, agentId: AGENT, runId: RERUN });
    expect(store.failRun).toHaveBeenCalledWith(RUN, 'lost', 'cancelled');
  });

  it('rethrows a worker shutdown without failing the run or stopping its daemon runs', async () => {
    verify.runVerify.mockReturnValue(new Promise(() => {}));
    const abort = new AbortController();
    const ctx = { heartbeat: vi.fn(), cancellationSignal: abort.signal };
    const planRuns = client();
    const run = createRunPlanRun({ pool, planRuns, maxMinutes: 120, activity: () => ctx });
    const pending = run(input);
    const shutdown = new CancelledFailure('WORKER_SHUTDOWN');
    abort.abort(shutdown);
    await expect(pending).rejects.toBe(shutdown);
    expect(planRuns.stop).not.toHaveBeenCalled();
    expect(store.failRun).not.toHaveBeenCalled();
  });
});

describe('withHeartbeat', () => {
  it('runs the function as it is without a context', async () => {
    expect(await withHeartbeat(undefined, async () => 7)).toBe(7);
  });
});

describe('failPlanRun', () => {
  const failInput = { userId: USER, runId: RUN, error: 'activity_timed_out: Heartbeat <x>' };

  it('fails a live run lost with the leading code of the error and stops its daemon runs', async () => {
    const planRuns = client();
    await createFailPlanRun({ pool, planRuns })(failInput);
    expect(store.failRun).toHaveBeenCalledWith(RUN, 'lost', 'activity_timed_out');
    expect(planRuns.stop).toHaveBeenCalledTimes(2);
  });

  it('leaves a finished run and an unknown or foreign run alone', async () => {
    const planRuns = client();
    store.loadRun.mockResolvedValueOnce(row({ state: 'passed' })).mockResolvedValueOnce(undefined);
    await createFailPlanRun({ pool, planRuns })(failInput);
    await createFailPlanRun({ pool, planRuns })(failInput);
    expect(store.failRun).not.toHaveBeenCalled();
    expect(planRuns.stop).not.toHaveBeenCalled();
  });

  it('uses a fixed code when the error has no leading code', async () => {
    await createFailPlanRun({ pool })({ ...failInput, error: 'Boom' });
    expect(store.failRun).toHaveBeenCalledWith(RUN, 'lost', 'failed');
  });
});

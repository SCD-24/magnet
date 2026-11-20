import { createHash } from 'node:crypto';
import { PLAN_ATTEMPTS_BEFORE_ESCALATION } from '@magnet/api-contract/plan';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanRunClient, PlanRunResult, PlanRunStatus, RepoFacts } from './plan-run-client.js';
import type { ApprovedCheck, PlanRunRow, PlanRunStore } from './plan-run-store.js';
import { runVerify } from './plan-run-verify.js';

const db = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => unknown) => fn({}),
}));
vi.mock('./dev-settings.js', async (orig) => ({
  ...(await orig<typeof import('./dev-settings.js')>()),
  loadDevSettings: db.load,
}));

const AGENT = '01HZZZZZZZZZZZZZZZZZZZZZZA';
const USER = '01HZZZZZZZZZZZZZZZZZZZZZZ1';
const RUN = '01HZZZZZZZZZZZZZZZZZZZZZZR';
const RERUN = '01HZZZZZZZZZZZZZZZZZZZZZZS';
const HEAD = 'c'.repeat(40);
const NOW = Date.UTC(2026, 0, 1);
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const UNIT: ApprovedCheck = {
  ...{ id: 'unit', tier: 'fast', command: 'pnpm unit', scriptSha256: sha('script unit') },
  ...{ approvalHash: sha('approval unit'), reportPath: null, timeoutS: 600 },
};

const run = (): PlanRunRow => ({
  ...{ id: RUN, agentId: AGENT, kind: 'verify', scope: 'wave', wave: 1, repoPath: '~/code/app' },
  ...{ commitSha: null, rerunId: RERUN, state: 'requested', error: null, args: {} },
  ...{ requestedTaskId: 'T', taskIds: [], startedAt: null },
  plan: {
    ...{ id: '01HZZZZZZZZZZZZZZZZZZZZZZP', agentId: AGENT, repoKey: 'git.example.org/team/app' },
    ...{ baseSha: null, baseRef: 'main', branch: 'feat/x', status: 'open' },
  },
});
const unit = (exitCode: number): PlanRunResult => ({
  ...{ id: 'unit', exitCode, durationMs: 2000, outputTail: 'tail', timedOut: false, ran: true },
  ...{ scriptText: 'script unit', scriptSha256: sha('script unit'), scriptChanged: false },
  ...{ report: new Uint8Array(), reportTruncated: false },
});
const status = (exitCode: number): PlanRunStatus => ({
  ...{ state: 'done', results: [unit(exitCode)], stopped: false, error: '' },
});
const facts: RepoFacts = {
  ...{ headSha: HEAD, baseIsAncestor: true, remoteBaseSha: '', baseOnRemoteBase: false },
  ...{ changesBaseSha: '', changesJson: '', changesExit: 0, secretsJson: '', secretsExit: 0 },
  ...{ ancestors: [], originUrl: 'https://git.example.org/team/app.git' },
};

function setup(answer: Record<string, unknown> = {}) {
  const store = {
    approvedChecks: vi.fn().mockResolvedValue([UNIT]),
    taskHeads: vi.fn().mockResolvedValue(new Map()),
    startRun: vi
      .fn()
      .mockResolvedValue({ state: 'running', commit: HEAD, startedAt: new Date(NOW) }),
    finishVerify: vi.fn(async () => ({
      ...{ done: [], escalate: true, unmerged: [], run_passed: false },
      ...answer,
    })),
    failRun: vi.fn(),
  };
  const planRuns = {
    repoFacts: vi.fn().mockResolvedValue(facts),
    start: vi.fn().mockResolvedValue({ state: 'queued' }),
    get: vi.fn(async ({ runId }: { runId: string }) => status(runId === RUN ? 1 : 0)),
    stop: vi.fn().mockResolvedValue(undefined),
  };
  const logger = { warn: vi.fn() };
  const deps = {
    ...{ store: store as unknown as PlanRunStore, planRuns: planRuns as unknown as PlanRunClient },
    ...{ userId: USER, maxMinutes: 120, pool: {} as never, logger },
  };
  return { store, planRuns, logger, deps };
}

async function go(deps: ReturnType<typeof setup>['deps'], pool = true) {
  const { pool: p, ...rest } = deps;
  const p1 = runVerify(pool ? { ...rest, pool: p } : rest, run());
  await vi.runAllTimersAsync();
  return p1;
}
const attempts = (s: ReturnType<typeof setup>) =>
  (s.store.finishVerify.mock.calls as unknown as [string, { attempt: number }[]][])[0]![1].map(
    (r) => r.attempt,
  );

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  db.load.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('runVerify: the rerun_failed setting', () => {
  it('with the setting off, runs once and records attempt 1 only', async () => {
    db.load.mockResolvedValue({ rerunFailed: false });
    const s = setup();
    const out = await go(s.deps);
    expect(s.planRuns.start).toHaveBeenCalledTimes(1);
    expect(attempts(s)).toEqual([1]);
    expect(out.content).toContain('unit (fast): failed (exit 1)');
    expect(out.content).not.toContain('flaky');
  });

  it('with the setting on, reruns the failed check once and marks it flaky', async () => {
    db.load.mockResolvedValue({ rerunFailed: true });
    const s = setup();
    const out = await go(s.deps);
    expect(s.planRuns.start).toHaveBeenCalledTimes(2);
    expect(attempts(s)).toEqual([1, 2]);
    expect(out.content).toContain('passed on the second run (flaky)');
    expect(db.load).toHaveBeenCalledTimes(1);
  });

  it('reruns and logs once, with no payload, when the settings read fails', async () => {
    db.load.mockRejectedValue(new Error('SELECT secret FROM tbl'));
    const s = setup();
    await go(s.deps);
    expect(attempts(s)).toEqual([1, 2]);
    expect(s.logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(s.logger.warn.mock.calls)).not.toMatch(/secret|pnpm|tail/);
  });

  it('uses the default (rerun on) without a pool and reads nothing', async () => {
    const s = setup();
    await go(s.deps, false);
    expect(db.load).not.toHaveBeenCalled();
    expect(attempts(s)).toEqual([1, 2]);
  });
});

describe('runVerify: the attempt limit in the escalation sentence', () => {
  it('names attempt_limit from the store answer', async () => {
    const s = setup({ attempt_limit: 2 });
    const out = await go(s.deps);
    expect(out.content).toContain('failed verification 2 times: stop retrying');
  });

  it.each([
    ['absent', undefined],
    ['zero', 0],
    ['not an integer', 2.5],
  ])('falls back to the contract number when attempt_limit is %s', async (_n, limit) => {
    const s = setup(limit === undefined ? {} : { attempt_limit: limit });
    const out = await go(s.deps);
    expect(out.content).toContain(
      `failed verification ${PLAN_ATTEMPTS_BEFORE_ESCALATION} times: stop retrying`,
    );
  });
});

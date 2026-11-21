import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanRunClient, PlanRunResult, PlanRunStatus, RepoFacts } from './plan-run-client.js';
import type { ApprovedCheck, PlanRunRow, PlanRunStore } from './plan-run-store.js';
import { runVerify } from './plan-run-verify.js';

const db = vi.hoisted(() => ({ load: vi.fn(), budgets: vi.fn() }));
vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => unknown) => fn({}),
}));
vi.mock('./dev-settings.js', async (orig) => ({
  ...(await orig<typeof import('./dev-settings.js')>()),
  loadDevSettings: db.load,
}));
vi.mock('./plan-run-budget.js', async (orig) => ({
  ...(await orig<typeof import('./plan-run-budget.js')>()),
  loadBudgets: db.budgets,
}));

const AGENT = '01HZZZZZZZZZZZZZZZZZZZZZZA';
const USER = '01HZZZZZZZZZZZZZZZZZZZZZZ1';
const RUN = '01HZZZZZZZZZZZZZZZZZZZZZZR';
const HEAD = 'c'.repeat(40);
const NOW = Date.UTC(2026, 0, 1);
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const check = (id: string, tier: 'setup' | 'fast', timeoutS: number): ApprovedCheck => ({
  ...{ id, tier, command: `pnpm ${id}`, scriptSha256: sha(`script ${id}`) },
  ...{ approvalHash: sha(`approval ${id}`), reportPath: null, timeoutS },
});
const SETUP = check('install', 'setup', 300);
const UNIT = check('unit', 'fast', 600);
/** unit usually takes 10 s and may take 15 s. */
const USUAL = { medianMs: 10_000, budgetMs: 15_000 };
const SETTINGS = { rerunFailed: false, checkBudgetPercent: 50 };

const run = (): PlanRunRow => ({
  ...{ id: RUN, agentId: AGENT, kind: 'verify', scope: 'wave', wave: 1, repoPath: '~/code/app' },
  ...{ commitSha: null, rerunId: null, state: 'requested', error: null, args: {} },
  ...{ requestedTaskId: 'T', taskIds: [], startedAt: null },
  plan: {
    ...{ id: '01HZZZZZZZZZZZZZZZZZZZZZZP', agentId: AGENT, repoKey: 'git.example.org/team/app' },
    ...{ baseSha: null, baseRef: 'main', branch: 'feat/x', status: 'open' },
  },
});
const unit = (durationMs: number, timedOut = false): PlanRunResult => ({
  ...{ id: 'unit', exitCode: timedOut ? -1 : 0, durationMs, outputTail: '', timedOut, ran: true },
  ...{ scriptText: 'script unit', scriptSha256: sha('script unit'), scriptChanged: false },
  ...{ report: new Uint8Array(), reportTruncated: false },
});
const facts: RepoFacts = {
  ...{ headSha: HEAD, baseIsAncestor: true, remoteBaseSha: '', baseOnRemoteBase: false },
  ...{ changesBaseSha: '', changesJson: '', changesExit: 0, secretsJson: '', secretsExit: 0 },
  ...{ ancestors: [], originUrl: 'https://git.example.org/team/app.git' },
};

function setup(result: PlanRunResult) {
  const store = {
    approvedChecks: vi.fn().mockResolvedValue([SETUP, UNIT]),
    taskHeads: vi.fn().mockResolvedValue(new Map()),
    startRun: vi
      .fn()
      .mockResolvedValue({ state: 'running', commit: HEAD, startedAt: new Date(NOW) }),
    finishVerify: vi.fn(async () => ({
      done: [],
      escalate: false,
      unmerged: [],
      run_passed: true,
    })),
    failRun: vi.fn(),
  };
  const status: PlanRunStatus = { state: 'done', results: [result], stopped: false, error: '' };
  const planRuns = {
    repoFacts: vi.fn().mockResolvedValue(facts),
    start: vi.fn().mockResolvedValue({ state: 'queued' }),
    get: vi.fn().mockResolvedValue(status),
    stop: vi.fn().mockResolvedValue(undefined),
  };
  const logger = { warn: vi.fn() };
  const deps = {
    ...{ store: store as unknown as PlanRunStore, planRuns: planRuns as unknown as PlanRunClient },
    ...{ userId: USER, maxMinutes: 120, pool: {} as never, logger },
  };
  return { planRuns, logger, deps };
}

async function go(s: ReturnType<typeof setup>, pool = true) {
  const { pool: p, ...rest } = s.deps;
  const out = runVerify(pool ? { ...rest, pool: p } : rest, run());
  await vi.runAllTimersAsync();
  return out;
}

/** The timeouts in seconds of the setup and the unit check of the one daemon start. */
function sent(s: ReturnType<typeof setup>) {
  const req = s.planRuns.start.mock.calls[0]![0] as {
    setup: { timeoutS: number };
    checks: { timeoutS: number }[];
  };
  return { setup: req.setup.timeoutS, unit: req.checks[0]!.timeoutS };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  db.load.mockReset();
  db.budgets.mockReset();
  db.budgets.mockResolvedValue(new Map([['unit', USUAL]]));
});
afterEach(() => vi.useRealTimers());

describe('runVerify: the check_budget setting', () => {
  it('with off, reads no history and changes nothing', async () => {
    db.load.mockResolvedValue({ ...SETTINGS, checkBudget: 'off' });
    const s = setup(unit(20_000));
    const out = await go(s);
    expect(db.budgets).not.toHaveBeenCalled();
    expect(sent(s)).toEqual({ setup: 300, unit: 600 });
    expect(out.content).toContain('unit (fast): passed in 20 s\n');
  });

  it('with warn, keeps the timeouts and names a pass over its budget', async () => {
    db.load.mockResolvedValue({ ...SETTINGS, checkBudget: 'warn' });
    const s = setup(unit(20_000));
    const out = await go(s);
    expect(db.budgets).toHaveBeenCalledTimes(1);
    expect(db.budgets.mock.calls[0]![3]).toBe(50);
    expect(sent(s)).toEqual({ setup: 300, unit: 600 });
    expect(out.content).toContain(
      'unit (fast): passed in 20 s - over its time budget: 15 s (usual 10 s)',
    );
  });

  it('with warn, adds nothing to a pass within its budget', async () => {
    db.load.mockResolvedValue({ ...SETTINGS, checkBudget: 'warn' });
    const out = await go(setup(unit(12_000)));
    expect(out.content).toContain('unit (fast): passed in 12 s\n');
  });

  it('with fail, sends the budget as the check timeout and not for the setup check', async () => {
    db.load.mockResolvedValue({ ...SETTINGS, checkBudget: 'fail' });
    const s = setup(unit(15_000, true));
    const out = await go(s);
    expect(sent(s)).toEqual({ setup: 300, unit: 15 });
    expect(out.content).toContain('unit (fast): stopped at its time budget (15 s; usual 10 s)');
  });

  it('with fail, never raises a timeout above the approved one', async () => {
    db.load.mockResolvedValue({ ...SETTINGS, checkBudget: 'fail' });
    db.budgets.mockResolvedValue(new Map([['unit', { medianMs: 500_000, budgetMs: 750_000 }]]));
    const s = setup(unit(600_000, true));
    const out = await go(s);
    expect(sent(s).unit).toBe(600);
    expect(out.content).toContain('unit (fast): timed out');
  });

  it('with fail, leaves a check without a budget at its approved timeout', async () => {
    db.load.mockResolvedValue({ ...SETTINGS, checkBudget: 'fail' });
    db.budgets.mockResolvedValue(new Map());
    const s = setup(unit(1000));
    await go(s);
    expect(sent(s).unit).toBe(600);
  });

  it('reads the settings once and warns without arguments when that fails', async () => {
    db.load.mockRejectedValue(new Error('SELECT secret FROM tbl'));
    const s = setup(unit(20_000));
    const out = await go(s);
    expect(db.budgets).not.toHaveBeenCalled();
    expect(sent(s)).toEqual({ setup: 300, unit: 600 });
    expect(s.logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(s.logger.warn.mock.calls)).not.toMatch(/secret|pnpm|tail/);
    expect(out.content).not.toContain('time budget');
  });

  it('runs without a budget and warns once when the history read fails', async () => {
    db.load.mockResolvedValue({ ...SETTINGS, checkBudget: 'fail' });
    db.budgets.mockRejectedValue(new Error('SELECT secret FROM tbl'));
    const s = setup(unit(20_000));
    const out = await go(s);
    expect(sent(s).unit).toBe(600);
    expect(s.logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(s.logger.warn.mock.calls)).not.toMatch(/secret|pnpm|tail/);
    expect(out.content).not.toContain('time budget');
  });

  it('has no budget without a pool, reads nothing and warns once', async () => {
    const s = setup(unit(20_000));
    const out = await go(s, false);
    expect(db.load).not.toHaveBeenCalled();
    expect(db.budgets).not.toHaveBeenCalled();
    expect(sent(s)).toEqual({ setup: 300, unit: 600 });
    expect(s.logger.warn).toHaveBeenCalledTimes(1);
    expect(out.content).not.toContain('time budget');
  });
});

import { createHash } from 'node:crypto';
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
const BASE = 'a'.repeat(40);
const NOW = Date.UTC(2026, 0, 1);
const TEMPLATE = 'pnpm test --since {base} --also {base}';
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const check = (id: string, extra: Partial<ApprovedCheck> = {}): ApprovedCheck => ({
  ...{ id, tier: 'fast', command: `pnpm ${id}`, scriptSha256: sha(`script ${id}`) },
  ...{ approvalHash: sha(`approval ${id}`), reportPath: null, timeoutS: 600 },
  ...extra,
});
const UNIT = check('unit', { affectedCommand: TEMPLATE });
const WEB = check('web', { paths: ['web/'] });
const API = check('api', { paths: ['api/'] });

interface Opts {
  scope?: string;
  args?: Record<string, unknown>;
  baseSha?: string | null;
  changed?: string[];
}

const run = (o: Opts): PlanRunRow => ({
  ...{ id: RUN, agentId: AGENT, kind: 'verify', scope: o.scope ?? 'wave', wave: 1 },
  ...{ repoPath: '~/code/app', commitSha: null, rerunId: RERUN, state: 'requested', error: null },
  ...{ args: o.args ?? {}, requestedTaskId: 'T', taskIds: [], startedAt: null },
  plan: {
    ...{ id: '01HZZZZZZZZZZZZZZZZZZZZZZP', agentId: AGENT, repoKey: 'git.example.org/team/app' },
    ...{ baseSha: o.baseSha === undefined ? BASE : o.baseSha, baseRef: 'main' },
    ...{ branch: 'feat/x', status: 'open' },
  },
});
/** What the VM reports for a check; `script` is the text of the script that ran. */
const res = (id: string, o: Partial<PlanRunResult> & { script?: string } = {}): PlanRunResult => {
  const { script = `script ${id}`, ...rest } = o;
  return {
    ...{ id, exitCode: 0, durationMs: 1000, outputTail: '', timedOut: false, ran: true },
    ...{ scriptText: script, scriptSha256: sha(script), scriptChanged: false },
    ...{ report: new Uint8Array(), reportTruncated: false },
    ...rest,
  };
};
const changedOf = (paths: string[]) =>
  JSON.stringify({ data: { changed: paths.map((path) => ({ path })), truncated: false } });

type Reports = Record<string, PlanRunResult[]>;

function setup(checks: ApprovedCheck[], reports: Reports, changed: string[] = ['api/x.ts']) {
  const facts: RepoFacts = {
    ...{ headSha: HEAD, baseIsAncestor: true, remoteBaseSha: '', baseOnRemoteBase: false },
    ...{ changesBaseSha: '', changesJson: changedOf(changed), changesExit: 0 },
    ...{ secretsJson: '', secretsExit: 0, ancestors: [] },
    ...{ originUrl: 'https://git.example.org/team/app.git' },
  };
  const store = {
    approvedChecks: vi.fn().mockResolvedValue(checks),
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
  const planRuns = {
    repoFacts: vi.fn().mockResolvedValue(facts),
    start: vi.fn().mockResolvedValue({ state: 'queued' }),
    get: vi.fn(async ({ runId }: { runId: string }): Promise<PlanRunStatus> => ({
      ...{ state: 'done', results: reports[runId] ?? [], stopped: false, error: '' },
    })),
    stop: vi.fn().mockResolvedValue(undefined),
  };
  const deps = {
    ...{ store: store as unknown as PlanRunStore, planRuns: planRuns as unknown as PlanRunClient },
    ...{ userId: USER, maxMinutes: 120, pool: {} as never },
  };
  return { store, planRuns, deps };
}

async function go(s: ReturnType<typeof setup>, o: Opts = {}) {
  const out = runVerify(s.deps, run(o));
  await vi.runAllTimersAsync();
  return out;
}

type Sent = { runId: string; checks: { id: string; command: string }[] };
/** What each daemon start was sent: the run and its checks' ids and commands. */
const starts = (s: ReturnType<typeof setup>) =>
  (s.planRuns.start.mock.calls as unknown as [Sent][]).map(([r]) => ({
    runId: r.runId,
    checks: r.checks.map((c) => [c.id, c.command]),
  }));
type Stored = { check_id: string; attempt: number; command: string; script_changed: boolean };
const stored = (s: ReturnType<typeof setup>) =>
  (s.store.finishVerify.mock.calls as unknown as [string, Stored[]][])[0]![1];
const RESOLVED = `pnpm test --since ${BASE} --also ${BASE}`;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  db.load.mockReset();
  db.load.mockResolvedValue({ rerunFailed: true, affectedTests: true });
});
afterEach(() => vi.useRealTimers());

describe('runVerify: a wave with affected tests on', () => {
  it('neither sends nor records a check no changed file lies under, and says so', async () => {
    const s = setup([API, WEB], { [RUN]: [res('api')] });
    const out = await go(s);
    expect(starts(s)).toEqual([{ runId: RUN, checks: [['api', 'pnpm api']] }]);
    expect(stored(s).map((r) => r.check_id)).toEqual(['api']);
    expect(out.content).toContain(
      'web (fast): not run for this wave (no changed file under its paths); it runs at the gate',
    );
  });

  it('sends the affected command resolved and records the approved text', async () => {
    const s = setup([UNIT], { [RUN]: [res('unit')] });
    await go(s);
    expect(starts(s)).toEqual([{ runId: RUN, checks: [['unit', RESOLVED]] }]);
    expect(stored(s)).toEqual([expect.objectContaining({ check_id: 'unit', command: TEMPLATE })]);
    expect(JSON.stringify(s.store.finishVerify.mock.calls)).not.toContain(BASE);
  });

  it('accepts a 64-character base', async () => {
    const base = 'b'.repeat(64);
    const s = setup([UNIT], { [RUN]: [res('unit')] });
    await go(s, { baseSha: base });
    expect(starts(s)[0]!.checks).toEqual([['unit', `pnpm test --since ${base} --also ${base}`]]);
  });

  it.each([
    ['missing', null],
    ['a branch name', 'main'],
    ['short', 'a'.repeat(7)],
    ['upper case', 'A'.repeat(40)],
  ])('refuses the run before any daemon call when the base is %s', async (_n, baseSha) => {
    const s = setup([UNIT], { [RUN]: [res('unit')] });
    const out = await go(s, { baseSha });
    expect(out.isError).toBe(true);
    expect(s.store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'plan_base_invalid');
    expect(s.planRuns.repoFacts).not.toHaveBeenCalled();
    expect(s.planRuns.start).not.toHaveBeenCalled();
    expect(s.store.startRun).not.toHaveBeenCalled();
    expect(s.store.finishVerify).not.toHaveBeenCalled();
  });

  it('refuses before any daemon call when its paths would skip the check with the affected command', async () => {
    const skipped = check('skipped', { affectedCommand: TEMPLATE, paths: ['web/'] });
    const s = setup([API, skipped], { [RUN]: [res('api')] });
    const out = await go(s, { baseSha: 'main' });
    expect(out.isError).toBe(true);
    expect(s.store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'plan_base_invalid');
    expect(s.planRuns.repoFacts).not.toHaveBeenCalled();
  });

  it('refuses before any daemon call when the settings cannot be read', async () => {
    db.load.mockRejectedValue(new Error('down'));
    const s = setup([UNIT], { [RUN]: [res('unit')] });
    await go(s, { baseSha: 'main' });
    expect(s.store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'plan_base_invalid');
    expect(s.planRuns.repoFacts).not.toHaveBeenCalled();
  });

  it('runs a check without an affected command whatever the base', async () => {
    const s = setup([API], { [RUN]: [res('api')] });
    await go(s, { baseSha: null });
    expect(starts(s)).toEqual([{ runId: RUN, checks: [['api', 'pnpm api']] }]);
  });

  it('decides by the stored scope: a plan run whose args say wave runs every check in full', async () => {
    const s = setup([UNIT, WEB], { [RUN]: [res('unit'), res('web')] });
    const out = await go(s, { scope: 'plan', args: { scope: 'wave' }, baseSha: 'main' });
    expect(out.isError).toBeUndefined();
    expect(starts(s)).toEqual([
      {
        runId: RUN,
        checks: [
          ['unit', 'pnpm unit'],
          ['web', 'pnpm web'],
        ],
      },
    ]);
    expect(stored(s).map((r) => r.command)).toEqual(['pnpm unit', 'pnpm web']);
    expect(out.content).not.toContain('not run for this wave');
  });

  it('sends every check with its full command for the scope plan', async () => {
    const s = setup([UNIT, WEB], { [RUN]: [res('unit'), res('web')] });
    await go(s, { scope: 'plan' });
    expect(starts(s)[0]!.checks).toEqual([
      ['unit', 'pnpm unit'],
      ['web', 'pnpm web'],
    ]);
  });

  it('drops a script_changed affected result and runs the full command in the second run', async () => {
    const changed = res('unit', { ran: false, scriptChanged: true, script: 'another' });
    const s = setup([UNIT, API], {
      [RUN]: [changed, res('api')],
      [RERUN]: [res('unit')],
    });
    const out = await go(s);
    expect(starts(s)).toEqual([
      {
        runId: RUN,
        checks: [
          ['api', 'pnpm api'],
          ['unit', RESOLVED],
        ],
      },
      { runId: RERUN, checks: [['unit', 'pnpm unit']] },
    ]);
    const rows = stored(s);
    expect(rows.map((r) => [r.check_id, r.attempt, r.command, r.script_changed])).toEqual([
      ['api', 1, 'pnpm api', false],
      ['unit', 1, 'pnpm unit', false],
    ]);
    expect(out.content).toContain(
      'unit (fast): passed in 1 s (its affected command names another script; the full command ran)',
    );
  });

  it('makes the fall-back run with rerun_failed off', async () => {
    db.load.mockResolvedValue({ rerunFailed: false, affectedTests: true });
    const changed = res('unit', { ran: false, scriptChanged: true, script: 'another' });
    const s = setup([UNIT], { [RUN]: [changed], [RERUN]: [res('unit', { exitCode: 1 })] });
    await go(s);
    expect(starts(s).map((r) => r.runId)).toEqual([RUN, RERUN]);
    expect(stored(s).map((r) => [r.attempt, r.command])).toEqual([[1, 'pnpm unit']]);
  });

  it('does not rerun a failed fall-back check again', async () => {
    const changed = res('unit', { ran: false, scriptChanged: true, script: 'another' });
    const s = setup([UNIT], { [RUN]: [changed], [RERUN]: [res('unit', { exitCode: 1 })] });
    await go(s);
    expect(s.planRuns.start).toHaveBeenCalledTimes(2);
    expect(stored(s)).toHaveLength(1);
  });

  it('sends the affected command again when a check that ran it fails', async () => {
    const s = setup([UNIT], { [RUN]: [res('unit', { exitCode: 1 })], [RERUN]: [res('unit')] });
    await go(s);
    expect(starts(s)).toEqual([
      { runId: RUN, checks: [['unit', RESOLVED]] },
      { runId: RERUN, checks: [['unit', RESOLVED]] },
    ]);
    expect(stored(s).map((r) => [r.attempt, r.command])).toEqual([
      [1, TEMPLATE],
      [2, TEMPLATE],
    ]);
  });
});

describe('runVerify: affected_tests off', () => {
  it('sends every check with its full command, as before', async () => {
    db.load.mockResolvedValue({ rerunFailed: true, affectedTests: false });
    const s = setup([UNIT, WEB], { [RUN]: [res('unit'), res('web')] });
    const out = await go(s, { baseSha: 'main' });
    expect(out.isError).toBeUndefined();
    expect(starts(s)).toEqual([
      {
        runId: RUN,
        checks: [
          ['unit', 'pnpm unit'],
          ['web', 'pnpm web'],
        ],
      },
    ]);
    expect(out.content).not.toContain('not run for this wave');
  });
});

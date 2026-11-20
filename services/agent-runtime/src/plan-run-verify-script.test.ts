import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanRunClient, PlanRunResult, RepoFacts } from './plan-run-client.js';
import type { ApprovedCheck, PlanRunRow, PlanRunStore } from './plan-run-store.js';
import { runVerify } from './plan-run-verify.js';

const AGENT = '01HZZZZZZZZZZZZZZZZZZZZZZA';
const USER = '01HZZZZZZZZZZZZZZZZZZZZZZ1';
const RUN = '01HZZZZZZZZZZZZZZZZZZZZZZR';
const HEAD = 'c'.repeat(40);
const NOW = Date.UTC(2026, 0, 1);
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

const LINT: ApprovedCheck = {
  ...{ id: 'lint', tier: 'fast', command: 'pnpm lint', scriptSha256: sha('script lint') },
  ...{ approvalHash: sha('approval'), reportPath: null, timeoutS: 600 },
};
const runRow = (): PlanRunRow => ({
  ...{ id: RUN, agentId: AGENT, kind: 'verify', scope: 'wave', wave: 1, repoPath: '~/code/app' },
  ...{ commitSha: null, rerunId: null, state: 'requested', error: null, args: {} },
  ...{ requestedTaskId: 'T', taskIds: ['n1'], startedAt: null },
  plan: {
    ...{ id: '01HZZZZZZZZZZZZZZZZZZZZZZP', agentId: AGENT, repoKey: 'git.example.org/team/app' },
    ...{ branch: 'feat/x', baseSha: null, baseRef: 'main', status: 'open' },
  },
});
const result = (extra: Partial<PlanRunResult>): PlanRunResult => ({
  ...{ id: 'lint', exitCode: 0, durationMs: 1, outputTail: 'out', timedOut: false, ran: true },
  ...{ scriptText: 'script lint', scriptSha256: sha('script lint'), scriptChanged: false },
  ...{ report: new Uint8Array(), reportTruncated: false },
  ...extra,
});
const facts: RepoFacts = {
  ...{ headSha: HEAD, baseIsAncestor: true, remoteBaseSha: '', baseOnRemoteBase: false },
  ...{ changesBaseSha: '', changesJson: '', changesExit: 0, secretsJson: '', secretsExit: 0 },
  ...{ ancestors: [], originUrl: 'https://git.example.org/team/app.git' },
};

function fakes(r: PlanRunResult) {
  const store = {
    approvedChecks: vi.fn().mockResolvedValue([LINT]),
    taskHeads: vi.fn().mockResolvedValue(new Map()),
    startRun: vi
      .fn()
      .mockResolvedValue({ state: 'running', commit: HEAD, startedAt: new Date(NOW) }),
    finishVerify: vi.fn<PlanRunStore['finishVerify']>().mockResolvedValue({
      ...{ done: [], escalate: false, unmerged: [], run_passed: false },
    }),
  };
  const planRuns = {
    repoFacts: vi.fn<PlanRunClient['repoFacts']>().mockResolvedValue(facts),
    start: vi.fn<PlanRunClient['start']>().mockResolvedValue({ state: 'queued' }),
    get: vi.fn<PlanRunClient['get']>().mockResolvedValue({
      ...{ state: 'done', results: [r], stopped: false, error: '' },
    }),
    stop: vi.fn<PlanRunClient['stop']>(),
  };
  return {
    store,
    planRuns,
    deps: { store: store as unknown as PlanRunStore, planRuns, userId: USER, maxMinutes: 120 },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('runVerify: what is recorded from the VM', () => {
  it('sends the output tail as text jsonb accepts, never starting mid-emoji', async () => {
    const f = fakes(result({ outputTail: `\0${'x'.repeat(65535)}😀\ud800` }));
    const pending = runVerify(f.deps, runRow());
    await vi.runAllTimersAsync();
    await pending;
    const text = f.store.finishVerify.mock.calls[0]?.[1][0]?.output_tail ?? '';
    expect(() => encodeURIComponent(text)).not.toThrow();
    expect(text).not.toContain('\0');
    expect(text.endsWith('😀�')).toBe(true);
    expect(text.length).toBeLessThanOrEqual(65536);
  });

  it('records a ran result whose script differs from the approved one as changed, not passed', async () => {
    const f = fakes(result({ scriptText: 'other', scriptSha256: sha('other') }));
    const pending = runVerify(f.deps, runRow());
    await vi.runAllTimersAsync();
    const out = await pending;
    expect(f.planRuns.start).toHaveBeenCalledTimes(1);
    expect(f.store.finishVerify.mock.calls[0]?.[1][0]).toMatchObject({
      ...{ ran: false, script_changed: true },
    });
    expect(out.content).toContain('lint (fast): not run: its script changed');
  });
});

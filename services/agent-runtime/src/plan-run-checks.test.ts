import { createHash } from 'node:crypto';
import { PLAN_RESOLVE_MAX_MINUTES } from '@magnet/runtime-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanRunBusy, PlanRunRefused } from './plan-run-client.js';
import type { PlanRunClient, PlanRunResult, PlanRunStatus, RepoFacts } from './plan-run-client.js';
import { cacheSeed, PlanRunStopped } from './plan-run-facts.js';
import { runChecks } from './plan-run-checks.js';
import type { ChecksAnswer } from './plan-run-checks.js';
import type { PlanRunRow } from './plan-run-store.js';

const AGENT = '01HZZZZZZZZZZZZZZZZZZZZZZA';
const USER = '01HZZZZZZZZZZZZZZZZZZZZZZ1';
const RUN = '01HZZZZZZZZZZZZZZZZZZZZZZR';
const HEAD = 'c'.repeat(40);
const KEY = 'git.example.org/team/app';
const NOW = Date.UTC(2026, 0, 1);
const MS_PER_MINUTE = 60_000;
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

const proposal = (id: string, extra: Record<string, unknown> = {}) => ({
  ...{ id, tier: 'fast', command: `pnpm ${id}`, timeout_s: 600, paths: [] },
  ...extra,
});

const runRow = (args: unknown, extra: Partial<PlanRunRow> = {}): PlanRunRow => ({
  ...{ id: RUN, agentId: AGENT, kind: 'resolve', scope: null, wave: null },
  ...{ repoPath: '~/code/app', commitSha: null, rerunId: null, state: 'requested', error: null },
  ...{ args: args as Record<string, unknown>, requestedTaskId: 'T', taskIds: [], startedAt: null },
  plan: {
    ...{ id: '01HZZZZZZZZZZZZZZZZZZZZZZP', agentId: AGENT, repoKey: KEY, branch: 'feat/x' },
    ...{ baseSha: 'a'.repeat(40), baseRef: 'main', status: 'open' },
  },
  ...extra,
});

const result = (id: string, text: string | null): PlanRunResult => ({
  ...{ id, exitCode: 0, durationMs: 0, outputTail: '', timedOut: false, ran: false },
  ...{ scriptText: text ?? '', scriptSha256: text === null ? '' : sha(text) },
  ...{ scriptChanged: false, report: new Uint8Array(), reportTruncated: false },
});
const done = (results: PlanRunResult[], extra: Partial<PlanRunStatus> = {}): PlanRunStatus => ({
  ...{ state: 'done', results, stopped: false, error: '' },
  ...extra,
});

const facts: RepoFacts = {
  ...{ headSha: HEAD, baseIsAncestor: false, remoteBaseSha: '', baseOnRemoteBase: false },
  ...{ changesBaseSha: '', changesJson: '', changesExit: 0, secretsJson: '', secretsExit: 0 },
  ...{ originUrl: 'https://git.example.org/team/app.git', ancestors: [] },
};

const answer = (extra: Partial<ChecksAnswer> = {}): ChecksAnswer => ({
  ...{ proposed: [], pending: [], approved: [], rejected: [], script_unresolved: [] },
  ...extra,
});

function fakes(statuses: PlanRunStatus[], reply: ChecksAnswer = answer()) {
  const store = {
    startRun: vi
      .fn()
      .mockResolvedValue({ state: 'running', commit: HEAD, startedAt: new Date(NOW) }),
    failRun: vi.fn().mockResolvedValue(undefined),
    finishChecks: vi.fn().mockResolvedValue(reply),
  };
  const planRuns = {
    repoFacts: vi.fn<PlanRunClient['repoFacts']>().mockResolvedValue(facts),
    start: vi.fn<PlanRunClient['start']>().mockResolvedValue({ state: 'queued' }),
    get: vi.fn<PlanRunClient['get']>(async () =>
      statuses.length > 1 ? statuses.shift()! : statuses[0]!,
    ),
    stop: vi.fn<PlanRunClient['stop']>().mockResolvedValue(undefined),
  };
  const heartbeat = vi.fn();
  return { store, planRuns, heartbeat, deps: { store, planRuns, userId: USER, heartbeat } };
}

async function settle<T>(p: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return p;
}

const sentTo = (f: ReturnType<typeof fakes>) => f.store.finishChecks.mock.calls[0]?.[1];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('runChecks: what the VM is asked', () => {
  it('reads the branch head, then resolves every proposal without running anything', async () => {
    const f = fakes([done([result('unit', 'vitest run'), result('lint', 'eslint .')])]);
    await settle(runChecks(f.deps, runRow([proposal('unit'), proposal('lint')])));
    expect(f.planRuns.repoFacts.mock.calls[0]?.[0]).toEqual({
      ...{ userId: USER, agentId: AGENT, repoPath: '~/code/app', branch: 'feat/x' },
      ...{ baseSha: '', baseRef: '', wantChanges: false, wantSecrets: false, ancestorShas: [] },
    });
    expect(f.store.startRun).toHaveBeenCalledWith(RUN, HEAD);
    expect(f.planRuns.start).toHaveBeenCalledTimes(1);
    expect(f.planRuns.start.mock.calls[0]?.[0]).toEqual({
      ...{ userId: USER, agentId: AGENT, runId: RUN, repoPath: '~/code/app', commitSha: HEAD },
      checks: ['unit', 'lint'].map((id) => ({
        ...{ id, command: `pnpm ${id}`, timeoutS: 60 },
        ...{ expectedScriptSha256: '', reportPath: '' },
      })),
      cacheSeed: cacheSeed({ repoKey: KEY, depsHash: '', head: HEAD, setupHash: '' }),
      resolveOnly: true,
    });
    expect(f.heartbeat).toHaveBeenCalled();
  });

  it('asks for HEAD when the plan has no branch', async () => {
    const f = fakes([done([result('unit', 'vitest run')])]);
    const base = runRow([proposal('unit')]);
    await settle(runChecks(f.deps, { ...base, plan: { ...base.plan, branch: null } }));
    expect(f.planRuns.repoFacts.mock.calls[0]?.[0].branch).toBe('');
  });

  it('starts at the stored commit when the run was started before', async () => {
    const f = fakes([done([result('unit', 'vitest run')])]);
    f.store.startRun.mockResolvedValue({
      ...{ state: 'running', commit: 'e'.repeat(40), startedAt: new Date(NOW) },
    });
    await settle(runChecks(f.deps, runRow([proposal('unit')])));
    expect(f.planRuns.start.mock.calls[0]?.[0].commitSha).toBe('e'.repeat(40));
  });

  it('waits and asks again while the VM is busy with another repository call', async () => {
    const f = fakes([done([result('unit', 'vitest run')])]);
    f.planRuns.repoFacts
      .mockRejectedValueOnce(new PlanRunBusy('repo_facts_busy'))
      .mockResolvedValue(facts);
    const out = await settle(runChecks(f.deps, runRow([proposal('unit')])));
    expect(f.planRuns.repoFacts).toHaveBeenCalledTimes(2);
    expect(out.isError).toBeUndefined();
  });
});

describe('runChecks: the files and the text', () => {
  it('files the resolved scripts, in the order of the proposals, and names each class', async () => {
    const ids = ['a1', 'b2', 'c3', 'd4'];
    const f = fakes(
      [done(ids.map((id) => result(id, `script ${id}`)))],
      answer({ proposed: ['a1'], pending: ['b2'], approved: ['c3'], rejected: ['d4'] }),
    );
    const out = await settle(runChecks(f.deps, runRow(ids.map((id) => proposal(id)))));
    expect(sentTo(f)).toEqual(
      ids.map((id) => ({ id, script_text: `script ${id}`, script_sha256: sha(`script ${id}`) })),
    );
    expect(out.taint).toEqual(['web']);
    expect(out.isError).toBeUndefined();
    for (const line of [
      "proposed: a1 - they wait for the user's approval on the Plans tab; tell the user and set the plan to needs_user if you cannot go on without them",
      'already approved: c3',
      'already waiting: b2',
      'rejected before, not proposed again: d4',
    ]) {
      expect(out.content).toContain(line);
    }
    expect(out.content).not.toContain('script a1');
    expect(f.store.failRun).not.toHaveBeenCalled();
  });

  it('writes only the lines that apply', async () => {
    const f = fakes([done([result('unit', 'vitest run')])], answer({ approved: ['unit'] }));
    const out = await settle(runChecks(f.deps, runRow([proposal('unit')])));
    expect(out.content).toContain('already approved: unit');
    for (const absent of ['proposed:', 'already waiting', 'rejected before', 'nothing binds']) {
      expect(out.content).not.toContain(absent);
    }
  });

  it('files an unbound command with the sha256 of the empty text and names it', async () => {
    const f = fakes([done([result('build', '')])], answer({ proposed: ['build'] }));
    const out = await settle(runChecks(f.deps, runRow([proposal('build')])));
    expect(sentTo(f)).toEqual([{ id: 'build', script_text: '', script_sha256: sha('') }]);
    expect(out.content).toContain(
      'nothing binds build: they name no script (an install command or a known tool), so the user approves their command text only',
    );
  });

  it('files nothing for an unresolved command, names it, and the run still passes', async () => {
    const f = fakes([done([result('unit', null)])], answer({ script_unresolved: ['unit'] }));
    const out = await settle(runChecks(f.deps, runRow([proposal('unit')])));
    expect(sentTo(f)).toEqual([{ id: 'unit', script_text: '', script_sha256: '' }]);
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain(
      'not proposed - magnet could not resolve what unit run: a check command is one simple command of plain words naming a package script, a make target, a just recipe, a script file or a known tool (`devflow script -- &lt;command&gt;` in the repository shows why); fix it and propose it again',
    );
    expect(f.store.failRun).not.toHaveBeenCalled();
  });

  it('files a script with NUL as unresolved, never as jsonb text', async () => {
    const dirty = result('unit', 'make\0 unit');
    const f = fakes([done([dirty])], answer({ script_unresolved: ['unit'] }));
    await settle(runChecks(f.deps, runRow([proposal('unit')])));
    expect(sentTo(f)).toEqual([{ id: 'unit', script_text: '', script_sha256: '' }]);
  });

  it('treats a proposal the VM answered no result for, or a bad hash, as unresolved', async () => {
    const lying = { ...result('lint', 'eslint .'), scriptSha256: sha('other') };
    const f = fakes([done([lying])], answer({ script_unresolved: ['lint', 'unit'] }));
    await settle(runChecks(f.deps, runRow([proposal('unit'), proposal('lint')])));
    expect(sentTo(f)).toEqual([
      { id: 'unit', script_text: '', script_sha256: '' },
      { id: 'lint', script_text: '', script_sha256: '' },
    ]);
  });

  it('handles bound, unbound and unresolved proposals in one run', async () => {
    const results = [result('unit', 'vitest run'), result('build', ''), result('odd', null)];
    const reply = answer({ proposed: ['unit', 'build'], script_unresolved: ['odd'] });
    const f = fakes([done(results)], reply);
    const out = await settle(
      runChecks(f.deps, runRow([proposal('unit'), proposal('build'), proposal('odd')])),
    );
    expect(out.content).toContain('proposed: unit, build');
    expect(out.content).toContain('nothing binds build:');
    expect(out.content).toContain('could not resolve what odd run');
    expect(out.content).not.toContain('nothing binds unit');
  });
});

describe('runChecks: refusals', () => {
  it('fails a foreign origin before anything is started or filed', async () => {
    const f = fakes([done([])]);
    f.planRuns.repoFacts.mockResolvedValue({ ...facts, originUrl: 'https://git.example.org/x/y' });
    const out = await settle(runChecks(f.deps, runRow([proposal('unit')])));
    expect(out).toEqual({
      ...{ content: 'repo_path is not the repository of this plan', taint: [], isError: true },
    });
    expect(f.store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'plan_repo_mismatch');
    expect(f.store.startRun).not.toHaveBeenCalled();
    expect(f.planRuns.start).not.toHaveBeenCalled();
    expect(f.store.finishChecks).not.toHaveBeenCalled();
  });

  it('refuses a SHA-256 repository', async () => {
    const f = fakes([done([])]);
    f.planRuns.repoFacts.mockResolvedValue({ ...facts, headSha: 'f'.repeat(64) });
    await settle(runChecks(f.deps, runRow([proposal('unit')])));
    expect(f.store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'repo_sha256');
  });

  it('runs no proposed command on an old image', async () => {
    const f = fakes([done([])]);
    f.planRuns.start.mockRejectedValue(new PlanRunRefused('vm_image_outdated'));
    const out = await settle(runChecks(f.deps, runRow([proposal('unit')])));
    expect(out.isError).toBe(true);
    expect(out.content).toBe('restart the computer to update it, then verify again');
    expect(f.store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'vm_image_outdated');
    expect(f.planRuns.get).not.toHaveBeenCalled();
    expect(f.store.finishChecks).not.toHaveBeenCalled();
  });

  it('fails the run lost when the VM lost it', async () => {
    const f = fakes([done([], { state: 'lost' })]);
    const out = await settle(runChecks(f.deps, runRow([proposal('unit')])));
    expect(out.isError).toBe(true);
    expect(f.store.failRun).toHaveBeenCalledWith(RUN, 'lost', 'vm_lost');
    expect(f.store.finishChecks).not.toHaveBeenCalled();
  });

  it('stops the daemon run and fails it when the 15-minute budget ends', async () => {
    const f = fakes([done([], { state: 'running' })]);
    const out = await settle(runChecks(f.deps, runRow([proposal('unit')])));
    const elapsed = Date.now() - NOW;
    expect(PLAN_RESOLVE_MAX_MINUTES).toBe(15);
    expect(elapsed).toBeLessThanOrEqual(PLAN_RESOLVE_MAX_MINUTES * MS_PER_MINUTE);
    expect(elapsed).toBeGreaterThan((PLAN_RESOLVE_MAX_MINUTES - 1) * MS_PER_MINUTE);
    expect(out.isError).toBe(true);
    expect(f.planRuns.stop).toHaveBeenCalledTimes(1);
    expect(f.store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'timed_out');
  });

  it.each([
    ['not an array', {}],
    ['a bad id', [proposal('Bad Id')]],
    ['no command', [{ ...proposal('unit'), command: '' }]],
    ['a repeated id', [proposal('unit'), proposal('unit')]],
    ['no proposal', []],
  ])('refuses args with %s before reading anything', async (_name, args) => {
    const f = fakes([done([])]);
    const out = await settle(runChecks(f.deps, runRow(args)));
    expect(out.isError).toBe(true);
    expect(f.store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'invalid');
    expect(f.planRuns.repoFacts).not.toHaveBeenCalled();
  });

  it('fails the run when the store refuses the filing, and rethrows nothing', async () => {
    const f = fakes([done([result('unit', 'vitest run')])]);
    f.store.finishChecks.mockRejectedValue(new PlanRunStopped('plan_cap'));
    const out = await settle(runChecks(f.deps, runRow([proposal('unit')])));
    expect(out.isError).toBe(true);
    expect(f.store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'plan_cap');
  });

  it('rethrows an unexpected error so the activity retries', async () => {
    const f = fakes([done([result('unit', 'vitest run')])]);
    const boom = new Error('connection reset');
    f.store.finishChecks.mockRejectedValue(boom);
    const pending = expect(runChecks(f.deps, runRow([proposal('unit')]))).rejects.toBe(boom);
    await vi.runAllTimersAsync();
    await pending;
    expect(f.store.failRun).not.toHaveBeenCalled();
  });

  it('makes no VM call for a finished run and returns a plain result', async () => {
    const f = fakes([done([])]);
    const ok = await runChecks(f.deps, runRow([proposal('unit')], { state: 'passed' }));
    expect(ok.isError).toBeUndefined();
    const lost = await runChecks(f.deps, runRow([], { state: 'lost', error: 'cancelled' }));
    expect(lost.isError).toBe(true);
    expect(f.planRuns.repoFacts).not.toHaveBeenCalled();
    expect(f.store.finishChecks).not.toHaveBeenCalled();
  });
});

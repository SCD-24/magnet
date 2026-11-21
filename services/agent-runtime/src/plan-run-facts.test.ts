import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanRunBusy, PlanRunRefused } from './plan-run-client.js';
import type { PlanRunClient, RepoFacts } from './plan-run-client.js';
import {
  bindingError,
  bindRun,
  cacheSeed,
  depsHashOf,
  failureText,
  PLAN_RUN_BUSY_DELAY_SECONDS,
  PLAN_RUN_BUSY_TRIES,
  PLAN_RUN_MAX_ANCESTORS,
  PlanRunStopped,
  withBusyRetry,
} from './plan-run-facts.js';
import type { PlanRunRow, PlanRunStore } from './plan-run-store.js';

const AGENT = '01HZZZZZZZZZZZZZZZZZZZZZZA';
const HEAD = 'c'.repeat(40);
const DELAY_MS = PLAN_RUN_BUSY_DELAY_SECONDS * 1000;

const run = (
  extra: Partial<PlanRunRow> = {},
  repoKey = 'git.example.org/team/app',
): PlanRunRow => ({
  ...{ id: '01HZZZZZZZZZZZZZZZZZZZZZZR', agentId: AGENT, kind: 'verify', scope: 'wave', wave: 1 },
  ...{ repoPath: '~/code/app', commitSha: null, rerunId: null, state: 'requested', error: null },
  ...{ args: {}, requestedTaskId: null, taskIds: ['n1', 'n2'], startedAt: null },
  plan: {
    ...{ id: '01HZZZZZZZZZZZZZZZZZZZZZZP', agentId: AGENT, repoKey, branch: 'feat/x' },
    ...{ baseSha: null, baseRef: 'main', status: 'open' },
  },
  ...extra,
});

const facts = (extra: Partial<RepoFacts> = {}): RepoFacts => ({
  ...{ headSha: HEAD, baseIsAncestor: true, remoteBaseSha: '', baseOnRemoteBase: false },
  ...{ changesBaseSha: '', changesJson: '', changesExit: 0, secretsJson: '', secretsExit: 0 },
  ...{ originUrl: 'https://git.example.org/team/app.git', ancestors: [] },
  ...extra,
});

describe('bindingError', () => {
  it('accepts the origin of the plan repository and refuses a foreign one', () => {
    expect(bindingError(run(), facts())).toBe('');
    expect(bindingError(run(), facts({ originUrl: 'git@git.example.org:team/app.git' }))).toBe('');
    const foreign = facts({ originUrl: 'https://git.example.org/other/app.git' });
    expect(bindingError(run(), foreign)).toBe('plan_repo_mismatch');
    expect(bindingError(run(), facts({ originUrl: '' }))).toBe('plan_repo_mismatch');
  });

  it('binds a local key to the run folder, not to the origin', () => {
    const local = run({}, `local:${AGENT}:~/code/app`);
    expect(bindingError(local, facts({ originUrl: '' }))).toBe('');
    expect(bindingError({ ...local, repoPath: '~/code/other' }, facts())).toBe(
      'plan_repo_mismatch',
    );
    const otherAgent = { ...local, plan: { ...local.plan, agentId: 'X'.repeat(26) } };
    expect(bindingError(otherAgent, facts())).toBe('plan_repo_mismatch');
  });

  it('refuses a SHA-256 head and any head that is not an object name', () => {
    expect(bindingError(run(), facts({ headSha: 'a'.repeat(64) }))).toBe('repo_sha256');
    expect(bindingError(run(), facts({ headSha: '' }))).toBe('repo_head_invalid');
    expect(bindingError(run(), facts({ headSha: 'C'.repeat(40) }))).toBe('repo_head_invalid');
  });
});

describe('bindRun', () => {
  const deps = (heads: Map<string, string>, answer: RepoFacts) => {
    const repoFacts = vi.fn<PlanRunClient['repoFacts']>().mockResolvedValue(answer);
    const store = { taskHeads: vi.fn().mockResolvedValue(heads) } as unknown as PlanRunStore;
    const planRuns = { repoFacts } as unknown as PlanRunClient;
    return { repoFacts, deps: { store, planRuns, userId: '1'.repeat(26) } };
  };

  it('sends the sub-agent heads in the one facts call and holds back the unproven tasks', async () => {
    const heads = new Map([
      ['n1', 'a'.repeat(40)],
      ['n2', 'b'.repeat(40)],
      ['n3', 'a'.repeat(40)],
    ]);
    const depsHash = 'd'.repeat(64);
    const changesJson = JSON.stringify({ data: { depsHash } });
    const answer = facts({ ancestors: [true, false], changesJson });
    const { repoFacts, deps: d } = deps(heads, answer);
    const bound = await bindRun(d, run({ taskIds: ['n1', 'n2', 'n3', 'n4'] }), Date.now() + 60_000);
    expect(repoFacts).toHaveBeenCalledTimes(1);
    expect(repoFacts.mock.calls[0]?.[0]).toEqual({
      ...{ userId: '1'.repeat(26), agentId: AGENT, repoPath: '~/code/app', branch: 'feat/x' },
      ...{ baseSha: '', baseRef: 'main', wantChanges: true, wantSecrets: false },
      ancestorShas: ['a'.repeat(40), 'b'.repeat(40)],
    });
    expect(bound).toEqual({ head: HEAD, depsHash, changesJson, unmerged: ['n2'] });
  });

  it('holds back a task whose newest sub-agent row has no head, whatever older rows proved', async () => {
    const answer = facts({ ancestors: [true] });
    const { deps: d } = deps(new Map([['n1', '']]), answer);
    const bound = await bindRun(d, run({ taskIds: ['n1'] }), Date.now() + 60_000);
    expect(bound.unmerged).toEqual(['n1']);
  });

  it('proves at most 64 heads: the tasks beyond them stay unmerged', async () => {
    const ids = Array.from({ length: 70 }, (_, i) => `t${i}`);
    const heads = new Map(ids.map((id, i) => [id, i.toString(16).padStart(40, '0')]));
    const answer = facts({ ancestors: Array.from({ length: 64 }, () => true) });
    const { repoFacts, deps: d } = deps(heads, answer);
    const bound = await bindRun(d, run({ taskIds: ids }), Date.now() + 60_000);
    expect(repoFacts.mock.calls[0]?.[0].ancestorShas).toHaveLength(PLAN_RUN_MAX_ANCESTORS);
    expect(bound.unmerged).toEqual(ids.slice(PLAN_RUN_MAX_ANCESTORS));
  });

  it('fails the binding with its code', async () => {
    const { deps: d } = deps(new Map(), facts({ originUrl: 'https://git.example.org/x/y' }));
    await expect(bindRun(d, run(), Date.now() + 60_000)).rejects.toEqual(
      new PlanRunStopped('plan_repo_mismatch'),
    );
  });
});

describe('withBusyRetry', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('calls again after a busy VM and answers the facts on the third call', async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new PlanRunBusy('repo_facts_busy'))
      .mockRejectedValueOnce(new PlanRunBusy('vm_busy'))
      .mockResolvedValue('facts');
    const done = withBusyRetry(fn, Date.now() + 10 * DELAY_MS);
    await vi.advanceTimersByTimeAsync(2 * DELAY_MS);
    await expect(done).resolves.toBe('facts');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('stops with the busy code after six calls', async () => {
    const fn = vi.fn().mockRejectedValue(new PlanRunBusy('vm_not_ready'));
    const done = withBusyRetry(fn, Date.now() + 100 * DELAY_MS);
    const settled = expect(done).rejects.toEqual(new PlanRunStopped('vm_not_ready'));
    await vi.advanceTimersByTimeAsync(PLAN_RUN_BUSY_TRIES * DELAY_MS);
    await settled;
    expect(fn).toHaveBeenCalledTimes(PLAN_RUN_BUSY_TRIES);
    expect(failureText('vm_not_ready')).toBe(
      'the computer is busy or still waking up; verify again in a minute',
    );
  });

  it('never retries a refusal', async () => {
    const fn = vi.fn().mockRejectedValue(new PlanRunRefused('repo_no_git'));
    await expect(withBusyRetry(fn, Date.now() + 100 * DELAY_MS)).rejects.toEqual(
      new PlanRunStopped('repo_no_git'),
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('never waits past the deadline', async () => {
    const fn = vi.fn().mockRejectedValue(new PlanRunBusy('vm_busy'));
    const done = withBusyRetry(fn, Date.now() + DELAY_MS + DELAY_MS / 2);
    const settled = expect(done).rejects.toEqual(new PlanRunStopped('vm_busy'));
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    await settled;
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('passes any other error on as it is', async () => {
    const boom = new Error('driver');
    await expect(withBusyRetry(vi.fn().mockRejectedValue(boom), Date.now())).rejects.toBe(boom);
  });
});

describe('the cache seed and the dependency hash', () => {
  const seed = { repoKey: 'git.example.org/team/app', depsHash: 'd'.repeat(64), head: HEAD };

  it('is stable for equal inputs and changes with the dependency hash or the setup', () => {
    const a = cacheSeed({ ...seed, setupHash: 'e'.repeat(64) });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(cacheSeed({ ...seed, setupHash: 'e'.repeat(64) })).toBe(a);
    expect(cacheSeed({ ...seed, depsHash: 'f'.repeat(64), setupHash: 'e'.repeat(64) })).not.toBe(a);
    expect(cacheSeed({ ...seed, setupHash: '' })).not.toBe(a);
  });

  it('uses the head commit when the dependency hash is unknown', () => {
    const unknown = cacheSeed({ ...seed, depsHash: '', setupHash: '' });
    expect(unknown).toBe(cacheSeed({ ...seed, depsHash: HEAD, setupHash: '' }));
    expect(unknown).not.toBe(
      cacheSeed({ ...seed, depsHash: '', head: 'e'.repeat(40), setupHash: '' }),
    );
  });

  it('reads only a well-formed depsHash out of the changes', () => {
    expect(depsHashOf(JSON.stringify({ data: { depsHash: 'a'.repeat(64) } }))).toBe('a'.repeat(64));
    expect(depsHashOf(JSON.stringify({ data: { depsHash: 'x' } }))).toBe('');
    expect(depsHashOf('not json')).toBe('');
    expect(depsHashOf('null')).toBe('');
  });
});

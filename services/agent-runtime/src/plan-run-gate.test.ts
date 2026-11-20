import { PLAN_RUN_FAILED_TEXT } from '@magnet/runtime-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanRunBusy, PlanRunRefused } from './plan-run-client.js';
import type { PlanRunClient, RepoFacts } from './plan-run-client.js';
import { runGate } from './plan-run-gate.js';
import type { GateAnswer, GateClause, GateFacts, PlanRunRow } from './plan-run-store.js';
import { readyText } from './plan-run-gate-text.js';

const USER = '01HZZZZZZZZZZZZZZZZZZZZZZ1';
const AGENT = '01HZZZZZZZZZZZZZZZZZZZZZZA';
const RUN = '01HZZZZZZZZZZZZZZZZZZZZZZR';
const HEAD = 'c'.repeat(40);
const OTHER = 'e'.repeat(40);
const BASE = 'b'.repeat(40);
const REMOTE = 'd'.repeat(40);
const ACK = 'The user must acknowledge this on the Plans tab; tell them and wait';

const row = (extra: Partial<PlanRunRow> = {}): PlanRunRow => ({
  ...{ id: RUN, agentId: AGENT, kind: 'gate', scope: null, wave: null, repoPath: '~/code/app' },
  ...{ commitSha: null, rerunId: null, state: 'requested', error: null, args: {} },
  ...{ requestedTaskId: null, taskIds: [], startedAt: null },
  plan: {
    ...{ id: '01HZZZZZZZZZZZZZZZZZZZZZZP', agentId: AGENT, repoKey: 'git.example.org/team/app' },
    ...{ branch: 'feat/x', baseSha: BASE, baseRef: 'main', status: 'open' },
  },
  ...extra,
});

const machine = (data: unknown, exit = 0) => JSON.stringify({ head: ['h'], data, exit });
const changes = (extra: Record<string, unknown> = {}) =>
  machine({ changed: [], truncated: false, checkFiles: [], skipMarkers: [], ...extra });

const repoFacts = (extra: Partial<RepoFacts> = {}): RepoFacts => ({
  ...{ headSha: HEAD, baseIsAncestor: true, remoteBaseSha: REMOTE, baseOnRemoteBase: true },
  ...{ changesBaseSha: BASE, changesJson: changes(), changesExit: 0 },
  ...{ secretsJson: machine({ findings: [] }), secretsExit: 0 },
  ...{ originUrl: 'https://git.example.org/team/app.git', ancestors: [], ...extra },
});

const ok = (id: string): GateClause => ({ id, ok: true, detail: `${id} detail` });
const answer = (extra: Partial<GateAnswer> = {}, clauses = [ok('tasks'), ok('secrets')]) => ({
  gate: { state: 'passed', commit: HEAD, clauses, check_files: [] },
  ...{ required: true, ready: true, mode: 'push-only', force_with_lease: false, ...extra },
});

const store = {
  loadRun: vi.fn(),
  approvedChecks: vi.fn(),
  taskHeads: vi.fn(),
  storedResults: vi.fn(),
  taskStates: vi.fn(),
  changedCards: vi.fn(),
  storedGate: vi.fn(),
  startRun: vi.fn(),
  finishVerify: vi.fn(),
  finishGate: vi.fn(),
  failRun: vi.fn(),
};
const planRuns = {
  repoFacts: vi.fn<PlanRunClient['repoFacts']>(),
  start: vi.fn<PlanRunClient['start']>(),
  get: vi.fn<PlanRunClient['get']>(),
  stop: vi.fn<PlanRunClient['stop']>(),
};
const deps = { store, planRuns, userId: USER, maxMinutes: 120 };
const sent = (): GateFacts => store.finishGate.mock.calls[0]?.[1];

beforeEach(() => {
  for (const fn of [...Object.values(store), ...Object.values(planRuns)]) fn.mockReset();
  planRuns.repoFacts.mockResolvedValue(repoFacts());
  store.startRun.mockResolvedValue({ state: 'running', commit: HEAD, startedAt: new Date() });
  store.finishGate.mockResolvedValue(answer());
  store.failRun.mockResolvedValue(undefined);
});
afterEach(() => vi.useRealTimers());

describe('runGate facts', () => {
  it('reads the plan branch against the plan base with both scans, then starts at the head', async () => {
    await runGate(deps, row());
    expect(planRuns.repoFacts).toHaveBeenCalledWith({
      ...{ userId: USER, agentId: AGENT, repoPath: '~/code/app', branch: 'feat/x' },
      ...{ baseSha: BASE, baseRef: 'main', wantChanges: true, wantSecrets: true },
      ancestorShas: [],
    });
    expect(store.startRun).toHaveBeenCalledWith(RUN, HEAD);
    expect(store.finishGate).toHaveBeenCalledWith(RUN, sent());
  });

  it('hands the store the remote base and the merge base the VM read, with a clean change', async () => {
    await runGate(deps, row());
    expect(sent()).toEqual({
      ...{ base_is_ancestor: true, remote_base_sha: REMOTE, changes_base_sha: BASE },
      ...{ base_on_remote_base: true, check_files: [], skip_markers: [] },
      ...{ changes_truncated: false, secrets_clean: true, secrets_count: 0 },
    });
  });

  it.each([
    ['a malformed changes document', { changesJson: '{"data"' }],
    ['a missing changes document', { changesJson: '', changesExit: -1 }],
    ['a change list the tool cut', { changesJson: changes({ truncated: true }) }],
  ])('marks the change list cut for %s', async (_name, extra) => {
    planRuns.repoFacts.mockResolvedValue(repoFacts(extra));
    await runGate(deps, row());
    expect(sent()).toMatchObject({ changes_truncated: true, secrets_clean: true });
  });

  it('passes the check files and skip markers of a good document', async () => {
    const json = changes({ checkFiles: ['ci/run.sh'], skipMarkers: ['a.test.ts:4'] });
    planRuns.repoFacts.mockResolvedValue(repoFacts({ changesJson: json }));
    await runGate(deps, row());
    expect(sent()).toMatchObject({ check_files: ['ci/run.sh'], skip_markers: ['a.test.ts:4'] });
  });

  it.each([
    [0, machine({ findings: [] }, 0), true, 0],
    [1, machine({ findings: [{ path: 'a', line: 1, rule: 'key' }] }, 1), false, 1],
    [2, machine({ findings: [] }, 2), false, 0],
    [3, machine({ findings: [] }, 3), false, 0],
    [-1, '', false, 0],
  ])('secrets exit %i is clean only without a finding', async (exit, json, clean, count) => {
    planRuns.repoFacts.mockResolvedValue(repoFacts({ secretsJson: json, secretsExit: exit }));
    await runGate(deps, row());
    expect(sent()).toMatchObject({ secrets_clean: clean, secrets_count: count });
  });

  it('fails the secrets clause for a missing secrets document though the base exists', async () => {
    planRuns.repoFacts.mockResolvedValue(repoFacts({ secretsJson: '', secretsExit: 0 }));
    await runGate(deps, row());
    expect(sent().secrets_clean).toBe(false);
  });

  it('never has the base an ancestor of a plan without a base sha', async () => {
    await runGate(deps, row({ plan: { ...row().plan, baseSha: null } }));
    expect(planRuns.repoFacts.mock.calls[0]?.[0].baseSha).toBe('');
    expect(sent().base_is_ancestor).toBe(false);
  });

  it('sends facts that prove nothing when a retry reads a head other than the stored commit', async () => {
    store.startRun.mockResolvedValue({ state: 'running', commit: OTHER, startedAt: new Date() });
    await runGate(deps, row({ state: 'running' }));
    expect(sent()).toMatchObject({
      ...{ base_is_ancestor: false, changes_truncated: true, secrets_clean: false },
    });
  });
});

describe('runGate refusals', () => {
  it('computes nothing for a foreign origin and tells the lead to ship again', async () => {
    planRuns.repoFacts.mockResolvedValue(repoFacts({ originUrl: 'https://example.org/x/y.git' }));
    const out = await runGate(deps, row());
    expect(out).toEqual({
      content:
        "repo_path is not the repository of this plan; ship again from the plan's repository",
      taint: [],
      isError: true,
    });
    expect(store.startRun).not.toHaveBeenCalled();
    expect(store.finishGate).not.toHaveBeenCalled();
    expect(store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'plan_repo_mismatch');
  });

  it('says ship again, not verify again, for a VM refusal', async () => {
    planRuns.repoFacts.mockRejectedValue(new PlanRunRefused('vm_image_outdated'));
    const out = await runGate(deps, row());
    expect(out.content).toBe('restart the computer to update it, then ship again');
    expect(store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'vm_image_outdated');
  });

  it('retries a busy VM after the busy delay', async () => {
    vi.useFakeTimers();
    planRuns.repoFacts.mockRejectedValueOnce(new PlanRunBusy('vm_busy'));
    const pending = runGate(deps, row());
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).isError).toBeUndefined();
    expect(planRuns.repoFacts).toHaveBeenCalledTimes(2);
  });

  it('fails the run with the refusal of the store', async () => {
    store.finishGate.mockRejectedValue(new Error('plan_invalid'));
    const out = await runGate(deps, row());
    expect(out).toEqual({ content: PLAN_RUN_FAILED_TEXT, taint: [], isError: true });
    expect(store.failRun).toHaveBeenCalledWith(RUN, 'failed', 'plan_invalid');
  });

  it('rethrows an unexpected store error without failing the run', async () => {
    const boom = new Error('connection reset');
    store.finishGate.mockRejectedValue(boom);
    await expect(runGate(deps, row())).rejects.toBe(boom);
    expect(store.failRun).not.toHaveBeenCalled();
  });

  it('tells the lead that a plan no longer open computed nothing', async () => {
    store.finishGate.mockResolvedValue({ refused: 'plan_not_open' });
    const out = await runGate(deps, row());
    expect(out).toEqual({
      ...{ content: 'the plan is no longer open; nothing was computed', taint: [] },
      isError: true,
    });
    expect(store.failRun).not.toHaveBeenCalled();
  });
});

describe('runGate result', () => {
  const content = async (a: unknown) => {
    store.finishGate.mockResolvedValue(a);
    const out = await runGate(deps, row());
    expect(out.taint).toEqual(['web']);
    expect(out.isError).toBeUndefined();
    return out.content;
  };

  it('reports a passed gate clause by clause, with the push-only next step', async () => {
    const text = await content(answer({}, [ok('tasks'), { id: 'review', ok: false, detail: 'x' }]));
    expect(text).toContain('ship gate on cccccccccccc: passed');
    expect(text).toContain('tasks: ok - tasks detail');
    expect(text).toContain('review: NOT ok - x');
    expect(text).toContain('push the plan branch, then call plan ship with result {pushed_sha}');
    expect(text).toContain('never force-push');
    expect(text).not.toContain('not required');
  });

  it.each([
    ['pr', true, 'open the pull request with the connector', 'you may use --force-with-lease'],
    ['pr', false, 'the commit the gate compared with', 'never force-push'],
    ['local', false, 'call plan ship with result {}', 'never force-push'],
  ])('tells the %s mode what to do (force-with-lease %s)', async (mode, lease, how, push) => {
    const text = await content(answer({ mode, force_with_lease: lease }));
    expect(text).toContain(how);
    expect(text).toContain(push);
  });

  it('asks for the acknowledgement of at most ten check files', async () => {
    const files = Array.from({ length: 12 }, (_, i) => `ci/f${i}.yml`);
    const gate = { state: 'needs_ack', commit: HEAD, clauses: [], check_files: files };
    const text = await content({ ...answer({ ready: false, mode: null }), gate });
    expect(text).toContain("ship gate on cccccccccccc: needs the user's acknowledgement");
    expect(text).toContain(`define the checks: ${files.slice(0, 10).join(', ')}. ${ACK}`);
    expect(text).not.toContain('ci/f10.yml');
    expect(text).not.toContain('push the plan branch');
  });

  it('reports a failed gate without a next step', async () => {
    const gate = { state: 'failed', commit: HEAD, clauses: [ok('tasks')], check_files: [] };
    const text = await content({ ...answer({ ready: false, mode: null }), gate });
    expect(text).toContain('ship gate on cccccccccccc: not passed');
    expect(text).not.toContain('plan ship with result');
    expect(text).not.toContain(ACK);
  });

  it('says the gate is not required when a plan not passed was made ready', async () => {
    const gate = { state: 'needs_ack', commit: HEAD, clauses: [], check_files: ['ci/a.yml'] };
    const text = await content({ ...answer({ required: false }), gate });
    expect(text).toContain('the gate is not required for this agent; the plan is ready to ship');
    expect(text).toContain(readyText('push-only', false));
    expect(text).not.toContain(ACK);
  });

  it('never lets a control character of a path reach the text', async () => {
    const gate = {
      state: 'needs_ack',
      commit: HEAD,
      clauses: [],
      check_files: ['ci/a\u001b[2J\nb'],
    };
    const text = await content({ ...answer({ ready: false, mode: null }), gate });
    expect(text).toContain('ci/a[2Jb');
    expect(text).not.toContain('\u001b');
  });
});

describe('runGate on a finished run', () => {
  const finished = (extra: Partial<PlanRunRow>) => row({ commitSha: HEAD, ...extra });

  it('rebuilds a passed run from the stored gate and computes nothing', async () => {
    store.storedGate.mockResolvedValue(answer({ ready: false, mode: 'local' }));
    const out = await runGate(deps, finished({ state: 'passed' }));
    expect(out.content).toContain('ship gate on cccccccccccc: passed');
    expect(out.content).toContain('call plan ship with result {}');
    expect(planRuns.repoFacts).not.toHaveBeenCalled();
    expect(store.finishGate).not.toHaveBeenCalled();
  });

  it('gives the failure text when the stored gate is of another commit', async () => {
    store.storedGate.mockResolvedValue({ ...answer(), gate: { ...answer().gate, commit: OTHER } });
    const out = await runGate(deps, finished({ state: 'failed' }));
    expect(out).toEqual({ content: PLAN_RUN_FAILED_TEXT, taint: [], isError: true });
  });

  it('gives the sentence of a failed run without reading the gate', async () => {
    const out = await runGate(deps, finished({ state: 'failed', error: 'plan_not_open' }));
    expect(out.content).toBe('the plan is no longer open; nothing was computed');
    expect(store.storedGate).not.toHaveBeenCalled();
  });
});

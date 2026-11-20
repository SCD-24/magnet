import { Code, ConnectError } from '@connectrpc/connect';
import { VerifyRunState } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import {
  createPlanRunClient,
  PlanRunBusy,
  PlanRunRefused,
  PLAN_RUN_REPO_FACTS_TIMEOUT_MS,
  PLAN_RUN_TIMEOUT_MS,
} from './plan-run-client.js';
import type { ComputerPlanRunClient } from './plan-run-client.js';

const ids = { userId: 'u1', agentId: 'a1' };
const runIds = { ...ids, runId: 'r1' };

const startReq = {
  ...runIds,
  repoPath: '~/repo',
  commitSha: 'abc',
  setup: { command: 'make setup', timeoutS: 60, expectedScriptSha256: 'aa' },
  checks: [
    { id: 'c1', command: 'make test', timeoutS: 30, expectedScriptSha256: '', reportPath: 'r.xml' },
  ],
  cacheSeed: 'seed',
  resolveOnly: false,
};

const factsReq = {
  ...ids,
  repoPath: '~/repo',
  branch: 'main',
  baseSha: 'b1',
  baseRef: 'main',
  wantChanges: true,
  wantSecrets: false,
  ancestorShas: ['b0'],
};

const factsRes = {
  headSha: 'h1',
  baseIsAncestor: true,
  remoteBaseSha: 'rb',
  baseOnRemoteBase: false,
  changesBaseSha: 'cb',
  changesJson: '{}',
  changesExit: 0,
  secretsJson: '',
  secretsExit: 0,
  originUrl: 'https://example.org/r.git',
  ancestors: [true],
};

const result = {
  id: 'c1',
  exitCode: 1,
  durationMs: 5n,
  outputTail: 'tail',
  timedOut: false,
  ran: true,
  scriptText: 'x',
  scriptSha256: 'aa',
  scriptChanged: false,
  report: new Uint8Array([1, 2]),
  reportTruncated: true,
};

type Rpc = (req: object, options: object) => Promise<unknown>;

function fakeClient(over: Partial<Record<keyof ComputerPlanRunClient, Rpc>> = {}) {
  const startVerifyRun = vi.fn<Rpc>(over.startVerifyRun ?? (async () => ({ state: 1 })));
  const getVerifyRun = vi.fn<Rpc>(
    over.getVerifyRun ??
      (async () => ({
        state: VerifyRunState.DONE,
        setup: undefined,
        results: [result],
        stopped: false,
        error: '',
      })),
  );
  const stopVerifyRun = vi.fn<Rpc>(over.stopVerifyRun ?? (async () => ({})));
  const getRepoFacts = vi.fn<Rpc>(over.getRepoFacts ?? (async () => factsRes));
  const client = { startVerifyRun, getVerifyRun, stopVerifyRun, getRepoFacts };
  return { client: client as unknown as ComputerPlanRunClient, ...client };
}

const failing = (code: Code, message: string) => ({
  getRepoFacts: async () => {
    throw new ConnectError(message, code);
  },
});

describe('createPlanRunClient mapping', () => {
  it('maps repoFacts with the long timeout', async () => {
    const f = fakeClient();
    const res = await createPlanRunClient(f.client).repoFacts(factsReq);
    expect(res).toEqual(factsRes);
    expect(f.getRepoFacts).toHaveBeenCalledWith(factsReq, {
      timeoutMs: PLAN_RUN_REPO_FACTS_TIMEOUT_MS,
    });
  });

  it('maps start, get and stop with the short timeout', async () => {
    const f = fakeClient();
    const client = createPlanRunClient(f.client);
    await expect(client.start(startReq)).resolves.toEqual({ state: 'queued' });
    const got = await client.get(runIds);
    await client.stop(runIds);
    expect(got).toMatchObject({ state: 'done', stopped: false, error: '' });
    expect(got.setup).toBeUndefined();
    expect(got.results[0]).toMatchObject({ id: 'c1', durationMs: 5, reportTruncated: true });
    expect(got.results[0]?.report).toEqual(new Uint8Array([1, 2]));
    const timeout = { timeoutMs: PLAN_RUN_TIMEOUT_MS };
    expect(f.startVerifyRun).toHaveBeenCalledWith(startReq, timeout);
    expect(f.getVerifyRun).toHaveBeenCalledWith(runIds, timeout);
    expect(f.stopVerifyRun).toHaveBeenCalledWith(runIds, timeout);
  });
});

describe('createPlanRunClient errors', () => {
  const call = (code: Code, message: string) =>
    createPlanRunClient(fakeClient(failing(code, message)).client).repoFacts(factsReq);

  it.each([
    [Code.ResourceExhausted, 'repo_facts_busy'],
    [Code.Unavailable, 'vm_not_ready'],
    [Code.Unavailable, 'vm_busy'],
  ])('retryable %s %s is PlanRunBusy', async (code, message) => {
    const error = await call(code, message).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlanRunBusy);
    expect(error).toMatchObject({ code: message });
  });

  it.each([
    [Code.FailedPrecondition, 'vm_image_outdated', 'vm_image_outdated'],
    [Code.FailedPrecondition, 'repo_too_large', 'repo_too_large'],
    [Code.FailedPrecondition, 'repo_grafts', 'repo_grafts'],
    [Code.FailedPrecondition, 'something else', 'refused'],
    [Code.ResourceExhausted, 'verify_queue_full', 'verify_queue_full'],
    [Code.DeadlineExceeded, 'repo_timed_out', 'verify_timed_out'],
    [Code.InvalidArgument, 'repo_path', 'invalid'],
    [Code.PermissionDenied, 'caller_not_allowed', 'caller_not_allowed'],
  ])('refusal %s %s is PlanRunRefused %s', async (code, message, expected) => {
    const error = await call(code, message).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlanRunRefused);
    expect(error).not.toBeInstanceOf(PlanRunBusy);
    expect(error).toMatchObject({ code: expected });
  });

  it('rethrows driver_failed and transport errors as they are', async () => {
    const driver = await call(Code.Unavailable, 'driver_failed').catch((e: unknown) => e);
    expect(driver).toBeInstanceOf(ConnectError);
    const other = new Error('socket closed');
    const f = fakeClient({ getRepoFacts: () => Promise.reject(other) });
    await expect(createPlanRunClient(f.client).repoFacts(factsReq)).rejects.toBe(other);
  });
});

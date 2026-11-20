import { Code, ConnectError } from '@connectrpc/connect';
import { SubAgentMergeOutcome, SubAgentMergeTarget } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceRefused } from './sub-agent-workspace.js';
import {
  computerWorkspaces,
  FINISH_WORKSPACE_TIMEOUT_MS,
  MERGE_WORKSPACES_TIMEOUT_MS,
  PREPARE_WORKSPACE_TIMEOUT_MS,
} from './workspace-client.js';
import type { ComputerWorkspaceClient } from './workspace-client.js';

const ids = { userId: 'u1', agentId: 'a1', subAgentId: 's1' };

const prepared = {
  path: '~/.sub-agents/s1',
  kind: 'worktree',
  branch: 'sub/s1',
  baseSha: 'abc123',
};

const merged = {
  target: SubAgentMergeTarget.UPDATED,
  headSha: 'f00d',
  results: [
    { subAgentId: 's1', outcome: SubAgentMergeOutcome.MERGED, conflictFiles: [] },
    {
      ...{ subAgentId: 's2', outcome: SubAgentMergeOutcome.CONFLICT },
      ...{ conflictFiles: ['a.ts'], conflictFilesTruncated: true },
    },
  ].map((r) => ({ conflictFilesTruncated: false, ...r })),
};

type Rpc = (req: object, options: object) => Promise<unknown>;

function fakeClient(over: Partial<Record<keyof ComputerWorkspaceClient, Rpc>> = {}) {
  const prepareSubAgentWorkspace = vi.fn<Rpc>(
    over.prepareSubAgentWorkspace ?? (async () => prepared),
  );
  const finishSubAgentWorkspace = vi.fn<Rpc>(
    over.finishSubAgentWorkspace ?? (async () => ({ kept: true, headSha: 'def456' })),
  );
  const mergeSubAgentWorkspaces = vi.fn<Rpc>(over.mergeSubAgentWorkspaces ?? (async () => merged));
  const client = { prepareSubAgentWorkspace, finishSubAgentWorkspace, mergeSubAgentWorkspaces };
  return { client, workspaces: computerWorkspaces(client as unknown as ComputerWorkspaceClient) };
}

const prepareReq = { ...ids, repoPath: '~/repo', baseRef: 'HEAD', requestId: 'r1' };

describe('computerWorkspaces prepare', () => {
  it('sends every request field with its timeout and maps the answer', async () => {
    const { client, workspaces } = fakeClient();

    await expect(workspaces.prepare(prepareReq)).resolves.toEqual({
      path: '~/.sub-agents/s1',
      kind: 'worktree',
      branch: 'sub/s1',
      baseSha: 'abc123',
    });
    expect(client.prepareSubAgentWorkspace).toHaveBeenCalledWith(
      { ...ids, repoPath: '~/repo', baseRef: 'HEAD', requestId: 'r1' },
      { timeoutMs: PREPARE_WORKSPACE_TIMEOUT_MS },
    );
    expect(PREPARE_WORKSPACE_TIMEOUT_MS).toBe(160_000);
  });

  it('sends an empty repo_path without repoPath and maps a folder', async () => {
    const folder = { path: '~/.sub-agents/s1', kind: 'folder', branch: '', baseSha: '' };
    const { client, workspaces } = fakeClient({ prepareSubAgentWorkspace: async () => folder });

    const res = await workspaces.prepare({ ...ids, baseRef: 'HEAD', requestId: 'r1' });

    expect(res).toEqual(folder);
    expect(client.prepareSubAgentWorkspace.mock.calls[0]?.[0]).toMatchObject({ repoPath: '' });
  });
});

describe('computerWorkspaces finish', () => {
  it('sends every request field with its timeout and maps the answer', async () => {
    const { client, workspaces } = fakeClient();

    const res = await workspaces.finish({ ...ids, repoPath: '~/repo', baseSha: 'abc123' });

    expect(res).toEqual({ kept: true, headSha: 'def456' });
    expect(client.finishSubAgentWorkspace).toHaveBeenCalledWith(
      { ...ids, repoPath: '~/repo', baseSha: 'abc123' },
      { timeoutMs: FINISH_WORKSPACE_TIMEOUT_MS },
    );
    expect(FINISH_WORKSPACE_TIMEOUT_MS).toBe(160_000);
  });

  it('sends an empty repo_path without repoPath', async () => {
    const { client, workspaces } = fakeClient();

    await workspaces.finish({ ...ids, baseSha: '' });

    expect(client.finishSubAgentWorkspace.mock.calls[0]?.[0]).toMatchObject({ repoPath: '' });
  });
});

const mergeReq = {
  ...{ userId: 'u1', agentId: 'a1', repoPath: '~/repo', targetBranch: 'feat/x' },
  branches: [
    { subAgentId: 's1', headSha: 'abc123' },
    { subAgentId: 's2', headSha: '' },
  ],
  requestId: 'm-1',
};

const answerWith = (target: SubAgentMergeTarget, outcome: SubAgentMergeOutcome) =>
  fakeClient({
    mergeSubAgentWorkspaces: async () => ({
      ...{ target, headSha: 'f00d' },
      results: [{ subAgentId: 's1', outcome, conflictFiles: [], conflictFilesTruncated: false }],
    }),
  }).workspaces;

describe('computerWorkspaces merge', () => {
  it('sends every branch with its head sha and its timeout and maps the answer', async () => {
    const { client, workspaces } = fakeClient();

    await expect(workspaces.merge?.(mergeReq)).resolves.toEqual({
      target: 'updated',
      headSha: 'f00d',
      results: [
        { subAgentId: 's1', outcome: 'merged', conflictFiles: [], truncated: false },
        { subAgentId: 's2', outcome: 'conflict', conflictFiles: ['a.ts'], truncated: true },
      ],
    });
    expect(client.mergeSubAgentWorkspaces).toHaveBeenCalledWith(mergeReq, {
      timeoutMs: MERGE_WORKSPACES_TIMEOUT_MS,
    });
    expect(MERGE_WORKSPACES_TIMEOUT_MS).toBe(560_000);
  });

  it.each([
    [SubAgentMergeOutcome.MERGED, 'merged'],
    [SubAgentMergeOutcome.CONFLICT, 'conflict'],
    [SubAgentMergeOutcome.UNCOMMITTED, 'uncommitted'],
    [SubAgentMergeOutcome.MISSING, 'missing'],
    [SubAgentMergeOutcome.FAILED, 'failed'],
    [SubAgentMergeOutcome.SKIPPED, 'skipped'],
  ])('maps outcome %s to %s', async (outcome, name) => {
    const res = await answerWith(SubAgentMergeTarget.UPDATED, outcome).merge?.(mergeReq);
    expect(res?.results[0]?.outcome).toBe(name);
  });

  it.each([
    [SubAgentMergeTarget.UPDATED, 'updated'],
    [SubAgentMergeTarget.UNCHANGED, 'unchanged'],
    [SubAgentMergeTarget.BUSY, 'busy'],
  ])('maps target %s to %s', async (target, name) => {
    const res = await answerWith(target, SubAgentMergeOutcome.SKIPPED).merge?.(mergeReq);
    expect(res?.target).toBe(name);
  });

  it('throws an unspecified target or outcome as an error, not a refusal', async () => {
    const noTarget = answerWith(SubAgentMergeTarget.UNSPECIFIED, SubAgentMergeOutcome.MERGED);
    const noOutcome = answerWith(SubAgentMergeTarget.UPDATED, SubAgentMergeOutcome.UNSPECIFIED);

    for (const w of [noTarget, noOutcome]) {
      const thrown = await w.merge?.(mergeReq).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toBeInstanceOf(WorkspaceRefused);
    }
  });
});

const refusing = (error: unknown) => {
  const fail = async () => Promise.reject(error);
  return fakeClient({
    ...{ prepareSubAgentWorkspace: fail, finishSubAgentWorkspace: fail },
    mergeSubAgentWorkspaces: fail,
  }).workspaces;
};

async function refusalCode(error: unknown): Promise<string | undefined> {
  const thrown = await refusing(error)
    .prepare(prepareReq)
    .catch((e: unknown) => e);
  return thrown instanceof WorkspaceRefused ? thrown.code : undefined;
}

describe('computerWorkspaces refusals', () => {
  it.each([
    'vm_image_outdated',
    'workspace_git_failed',
    'workspace_refused',
    'workspace_no_git',
    'workspace_target_missing',
    'vm_not_running',
  ])('a FAILED_PRECONDITION %s becomes WorkspaceRefused with that code', async (message) => {
    expect(await refusalCode(new ConnectError(message, Code.FailedPrecondition))).toBe(message);
  });

  it.each([Code.InvalidArgument, Code.PermissionDenied])(
    'code %s is a refusal too',
    async (code) => {
      expect(await refusalCode(new ConnectError('workspace_refused', code))).toBe(
        'workspace_refused',
      );
    },
  );

  it("an unknown precondition message gives code 'refused'", async () => {
    expect(await refusalCode(new ConnectError('something_else', Code.FailedPrecondition))).toBe(
      'refused',
    );
  });

  it('a finish refusal becomes WorkspaceRefused', async () => {
    const error = new ConnectError('vm_not_running', Code.FailedPrecondition);

    await expect(refusing(error).finish({ ...ids, baseSha: '' })).rejects.toMatchObject({
      name: 'WorkspaceRefused',
      code: 'vm_not_running',
    });
  });

  it('a merge refusal becomes WorkspaceRefused', async () => {
    const error = new ConnectError('workspace_refused', Code.FailedPrecondition);

    await expect(refusing(error).merge?.(mergeReq)).rejects.toMatchObject({
      name: 'WorkspaceRefused',
      code: 'workspace_refused',
    });
  });

  it.each([
    new ConnectError('vm_busy', Code.Unavailable),
    new ConnectError('workspace_timed_out', Code.DeadlineExceeded),
    new Error('socket hang up'),
  ])('rethrows %s as it is, so the activity retries', async (error) => {
    await expect(refusing(error).prepare(prepareReq)).rejects.toBe(error);
    await expect(refusing(error).finish({ ...ids, baseSha: '' })).rejects.toBe(error);
    await expect(refusing(error).merge?.(mergeReq)).rejects.toBe(error);
  });
});

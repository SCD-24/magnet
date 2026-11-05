import { create } from '@bufbuild/protobuf';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ insert: vi.fn(), list: vi.fn(), query: vi.fn() }));
vi.mock('@magnet/db', () => ({
  insertSecretRequest: mocks.insert,
  listUserSecrets: mocks.list,
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import {
  executeSecrets,
  isSecretsTool,
  runSecretsCall,
  SECRETS_FAILED_TEXT,
  SECRETS_ROLE_SQL,
} from './executor.js';
import { runToolUses } from '../activities/tools.js';
import type { GuardClient } from '../guard/client.js';
import type { ToolContext } from '../activities/tools.js';

const pool = {} as pg.Pool;
const REQUEST = { name: 'github', host: 'api.github.com', scheme: 'bearer', reason: 'read repos' };
const row = (over: Record<string, unknown> = {}) => ({
  ...{ name: 'github', host: 'api.github.com', scheme: 'bearer', status: 'pending' },
  ...{ id: 'row-1', user_id: 'u1', reason: 'secret-reason', ...over },
});
const call = (action: string, input: Record<string, unknown> = {}) => ({
  ...{ pool, userId: 'u1', agentId: 'a1', taskId: 't1', action, input },
});
const request = (input: Record<string, unknown> = REQUEST) =>
  executeSecrets(call('request', input));

describe('executeSecrets', () => {
  beforeEach(() => vi.resetAllMocks());

  it('recognises the secrets tool ref', () => {
    expect(isSecretsTool('secrets@1:request')).toBe(true);
    expect(isSecretsTool('skills@1:read')).toBe(false);
  });

  it('inserts a pending row with the agent and task ids under the worker role', async () => {
    mocks.list.mockResolvedValue([]);
    mocks.insert.mockResolvedValue(row());
    const out = await request({ ...REQUEST, scheme: 'header', header: 'X-Api-Key' });
    expect(mocks.query).toHaveBeenCalledWith(SECRETS_ROLE_SQL);
    expect(mocks.insert).toHaveBeenCalledWith(expect.anything(), {
      ...{ userId: 'u1', name: 'github', host: 'api.github.com', scheme: 'header' },
      ...{ header: 'X-Api-Key', username: null, reason: 'read repos' },
      ...{ requestedByAgent: 'a1', taskId: 't1' },
    });
    expect(out).toMatchObject({ ok: true, result: { name: 'github', status: 'pending' } });
    const message = (out as { result: { message: string } }).result.message;
    expect(message).toContain('asked in chat');
    expect(message).toContain('never be shown the value');
    expect(message).toContain(
      'Requests to api.github.com from your computer will carry the secret',
    );
  });

  it('returns the existing status on a repeat request without inserting', async () => {
    mocks.list.mockResolvedValue([row({ status: 'set' })]);
    const out = await request();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(out).toMatchObject({ ok: true, result: { status: 'set' } });
    expect(JSON.stringify(out)).toContain('you can use it now');
    expect(JSON.stringify(out)).not.toContain('user.github');
  });

  it('tells the agent a revoked name is taken and to use another name', async () => {
    mocks.list.mockResolvedValue([row({ status: 'revoked' })]);
    const out = await request();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(out).toMatchObject({ ok: true, result: { status: 'revoked' } });
    expect(JSON.stringify(out)).toContain('request another name');
  });

  it('refuses a second active secret on the same host with a clear error', async () => {
    mocks.list.mockResolvedValue([row({ name: 'other' })]);
    const out = await request();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(out).toEqual({
      ok: false,
      text: expect.stringContaining('api.github.com already has the active secret other'),
    });
  });

  it('allows the host again when its other secret is revoked', async () => {
    mocks.list.mockResolvedValue([row({ name: 'other', status: 'revoked' })]);
    mocks.insert.mockResolvedValue(row());
    expect(await request()).toMatchObject({ ok: true });
    expect(mocks.insert).toHaveBeenCalledOnce();
  });

  it.each([
    ['a bad name', { name: 'Bad Name' }, 'name'],
    ['a host with a port', { host: 'api.github.com:443' }, 'host'],
    ['a header on bearer', { header: 'X-Api-Key' }, 'header'],
    ['a forbidden header', { scheme: 'header', header: 'Cookie' }, 'header'],
    ['basic without a username', { scheme: 'basic' }, 'username'],
    ['no reason', { reason: '' }, 'reason'],
    ['a reason over 500 characters', { reason: 'r'.repeat(501) }, 'reason'],
  ])('rejects %s before reading or writing any row', async (_label, over, field) => {
    const out = await request({ ...REQUEST, ...over });
    expect(out).toEqual({
      ok: false,
      text: expect.stringMatching(new RegExp(`^invalid: ${field}`)),
    });
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('lists metadata only', async () => {
    mocks.list.mockResolvedValue([row()]);
    const out = await executeSecrets(call('list'));
    expect(out).toEqual({
      ok: true,
      result: {
        secrets: [{ name: 'github', host: 'api.github.com', scheme: 'bearer', status: 'pending' }],
      },
    });
  });

  it('rejects an unknown action', async () => {
    expect(await executeSecrets(call('delete'))).toEqual({
      ok: false,
      text: 'invalid: unknown secrets action',
    });
  });

  it('turns a unique violation into a conflict error', async () => {
    mocks.list.mockResolvedValue([]);
    mocks.insert.mockRejectedValue(Object.assign(new Error('dup'), { code: '23505' }));
    expect(await request()).toEqual({ ok: false, text: expect.stringContaining('conflict:') });
  });

  it('hides a database error behind a generic tool error and logs it', async () => {
    mocks.list.mockRejectedValue(new Error('connection refused: secret-detail'));
    const warn = vi.fn();
    const out = await executeSecrets({ ...call('list'), logger: { warn } });
    expect(out).toEqual({ ok: false, text: SECRETS_FAILED_TEXT });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'Error' }),
      'secrets.failed',
    );
  });
});

describe('runSecretsCall', () => {
  beforeEach(() => vi.resetAllMocks());
  const step = { pool, userId: 'u1', agentId: 'a1', taskId: 't1' };

  it('shapes a result as JSON tool_result content', async () => {
    mocks.list.mockResolvedValue([row()]);
    const { result } = await runSecretsCall(step, { toolUseId: 'tu1', input: {}, action: 'list' });
    expect(result).toMatchObject({ type: 'tool_result', toolUseId: 'tu1', isError: false });
    expect(JSON.parse(result.content as string)).toEqual({
      secrets: [{ name: 'github', host: 'api.github.com', scheme: 'bearer', status: 'pending' }],
    });
  });

  it('shapes a refusal as an error result', async () => {
    const { result } = await runSecretsCall(step, {
      toolUseId: 'tu2',
      input: null,
      action: 'bogus',
    });
    expect(result).toMatchObject({ toolUseId: 'tu2', isError: true });
  });
});

describe('tools.ts dispatch of secrets@1', () => {
  beforeEach(() => vi.resetAllMocks());
  const tool = {
    ...{ modelName: 'secrets_request', toolRef: 'secrets@1:request', toolId: 'secrets' },
    ...{ version: 1, action: 'request', description: 'asks', inputSchema: { type: 'object' } },
    ...{ destination: 'internal:secrets', credentialHandle: '' },
  };

  it('runs an ALLOWed call in the worker, not through the connector path', async () => {
    mocks.list.mockResolvedValue([]);
    mocks.insert.mockResolvedValue(row());
    const proposeAction = vi
      .fn()
      .mockResolvedValue(create(ActionOutcomeSchema, { outcome: Outcome.ALLOW, decisionId: 'd1' }));
    const ctx: ToolContext = {
      ...{ taskId: 't1', userId: 'u1', agentId: 'a1', definitionVersion: 'v1', pool },
      ...{ tools: [tool], newRequestId: () => 'req1' },
      guardFor: () => ({ proposeAction }) as unknown as GuardClient,
      gateEnforced: () => Promise.resolve(false),
    };
    const use = { type: 'tool_use', id: 'u1', name: 'secrets_request', input: REQUEST } as const;
    const batch = await runToolUses(ctx, [use]);
    expect(proposeAction).toHaveBeenCalledOnce();
    expect(mocks.insert).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ requestedByAgent: 'a1', taskId: 't1' }),
    );
    // The connector path would wrap the Guard's result as untrusted output; this is plain JSON.
    const block = batch.results[0]!;
    expect(block.isError).toBe(false);
    expect(JSON.parse(block.content as string)).toMatchObject({
      name: 'github',
      status: 'pending',
    });
    expect(ctx.executed).toBeUndefined();
  });
});

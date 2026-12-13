import { create } from '@bufbuild/protobuf';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  insert: vi.fn(),
  list: vi.fn(),
  active: vi.fn(),
  query: vi.fn(),
  attachable: vi.fn(),
}));
vi.mock('@magnet/db', () => ({
  insertSecretRequest: mocks.insert,
  listUserSecrets: mocks.list,
  listActiveHostSecrets: mocks.active,
  agentSecretsAttachable: mocks.attachable,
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
  ...{ id: 'row-1', user_id: 'u1', reason: 'secret-reason' },
  ...{ path_prefixes: [], agent_ids: ['a1'], unscoped_default: false, ...over },
});
const PAIR = [
  { name: 'X-Api-Key', secret: true },
  { name: 'X-App-Id', secret: false },
];
const STORED_PAIR = PAIR.map((entry) => ({ in: 'header', ...entry }));
const call = (action: string, input: Record<string, unknown> = {}) => ({
  ...{ pool, userId: 'u1', agentId: 'a1', taskId: 't1', action, input },
});
const request = (input: Record<string, unknown> = REQUEST) =>
  executeSecrets(call('request', input));

describe('executeSecrets', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.active.mockResolvedValue([]);
    mocks.attachable.mockResolvedValue(true);
  });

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
      ...{ requestedByAgent: 'a1', taskId: 't1', pathPrefixes: [], agentIds: ['a1'] },
    });
    expect(out).toMatchObject({ ok: true, result: { name: 'github', status: 'pending' } });
    const message = (out as { result: { message: string } }).result.message;
    expect(message).toContain('asked in chat');
    expect(message).toContain('never be shown the value');
    expect(message).toContain(
      'Requests to api.github.com from your computer will carry the secret',
    );
  });

  it.each(['askEachTime', 'ask_each_time'])('refuses %s in the input (#45)', async (key) => {
    mocks.list.mockResolvedValue([]);
    const out = await request({ ...REQUEST, [key]: true });
    expect(out).toMatchObject({ ok: false, text: expect.stringContaining(key) });
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('inserts a headers request with its injections and shows names and flags only', async () => {
    mocks.list.mockResolvedValue([]);
    mocks.insert.mockResolvedValue(row({ scheme: 'headers', injections: STORED_PAIR }));
    const out = await request({ ...REQUEST, scheme: 'headers', injections: PAIR });
    expect(mocks.insert).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scheme: 'headers', injections: STORED_PAIR }),
    );
    expect(mocks.insert.mock.calls[0]![1]).not.toHaveProperty('values');
    expect(out).toMatchObject({ ok: true, result: { scheme: 'headers', status: 'pending' } });
    expect((out as { result: { injections: unknown } }).result.injections).toEqual(PAIR);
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
    mocks.active.mockResolvedValue([row({ name: 'other' })]);
    const out = await request();
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(out).toEqual({
      ok: false,
      text: expect.stringMatching(
        /api\.github\.com already has the secret other for the host default/,
      ),
    });
  });

  it('names the existing secret and the clashing prefix', async () => {
    const mine = row({ name: 'mine', path_prefixes: ['/repos/o/r', '/repos/o/x'] });
    mocks.list.mockResolvedValue([mine]);
    mocks.active.mockResolvedValue([mine]);
    const out = await request({ ...REQUEST, name: 'new', path_prefixes: ['/Repos/O/R/'] });
    expect(out).toEqual({
      ok: false,
      text: expect.stringContaining('secret mine for the prefix /repos/o/r'),
    });
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('lets a prefix secret and a default coexist, and keeps the prefix canonical', async () => {
    const dflt = row({ name: 'dflt' });
    mocks.list.mockResolvedValue([dflt]);
    mocks.active.mockResolvedValue([dflt]);
    mocks.insert.mockResolvedValue(row({ name: 'new' }));
    const out = await request({ ...REQUEST, name: 'new', path_prefixes: ['/Repos/O/R/'] });
    expect(out).toMatchObject({ ok: true });
    expect(mocks.insert).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ pathPrefixes: ['/repos/o/r'], agentIds: ['a1'] }),
    );
  });

  it('ticks the requesting agent whatever only_this_agent says (#45 W8, Q4)', async () => {
    mocks.list.mockResolvedValue([]);
    mocks.insert.mockResolvedValue(row({ name: 'new' }));
    for (const only of [true, false, undefined]) {
      mocks.insert.mockClear();
      const input = only === undefined ? REQUEST : { ...REQUEST, only_this_agent: only };
      await request({ ...input, name: 'new' });
      expect(mocks.insert).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ agentIds: ['a1'] }),
      );
    }
  });

  it('does not conflict with a secret kept to another agent', async () => {
    const other = row({ name: 'theirs', agent_ids: ['a2'] });
    mocks.list.mockResolvedValue([other]);
    mocks.active.mockResolvedValue([other]);
    mocks.insert.mockResolvedValue(row({ name: 'new' }));
    expect(await request({ ...REQUEST, name: 'new', only_this_agent: true })).toMatchObject({
      ok: true,
    });
    expect(mocks.insert).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ agentIds: ['a1'] }),
    );
  });

  it('rejects a bad prefix with what is allowed, before reading any row', async () => {
    const out = await request({ ...REQUEST, path_prefixes: ['repos/x'] });
    expect(out).toEqual({
      ok: false,
      text: expect.stringMatching(/^invalid: path_prefixes: must start with \/.*allowed is/),
    });
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('rejects more than 8 prefixes', async () => {
    const many = Array.from({ length: 9 }, (_v, i) => `/p${i}`);
    const out = await request({ ...REQUEST, path_prefixes: many });
    expect(out).toEqual({ ok: false, text: expect.stringContaining('at most 8') });
  });

  it('allows the host again when its other secret is revoked', async () => {
    mocks.list.mockResolvedValue([row({ name: 'other', status: 'revoked' })]);
    mocks.active.mockResolvedValue([]);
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
    ['injections on bearer', { injections: PAIR }, 'injections'],
    ['headers without injections', { scheme: 'headers' }, 'injections'],
    ['headers with 1 entry', { scheme: 'headers', injections: [PAIR[0]] }, 'injections'],
    [
      'a blocked injection name',
      { scheme: 'headers', injections: [PAIR[0], { name: 'Cookie', secret: true }] },
      'injections\\.1\\.name',
    ],
    [
      'a value supplied with headers',
      { scheme: 'headers', injections: PAIR, value: 'agent-value' },
      'value',
    ],
  ])('rejects %s before reading or writing any row', async (_label, over, field) => {
    const out = await request({ ...REQUEST, ...over });
    expect(out).toEqual({
      ok: false,
      text: expect.stringMatching(new RegExp(`^invalid: ${field}`)),
    });
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('lists metadata, prefixes and whether the caller can use each, never a value', async () => {
    const mine = row({ path_prefixes: ['/repos/o/r'], agent_ids: ['a1'], status: 'set' });
    const theirs = row({ name: 'theirs', agent_ids: ['a2'], status: 'set' });
    const multi = row({ name: 'multi', scheme: 'headers', injections: STORED_PAIR, status: 'set' });
    mocks.list.mockResolvedValue([mine, row({ name: 'all', status: 'set' }), theirs, multi]);
    const out = await executeSecrets(call('list'));
    const base = { host: 'api.github.com', scheme: 'bearer', status: 'set' };
    expect(out).toEqual({
      ok: true,
      result: {
        secrets: [
          { ...base, name: 'github', path_prefixes: ['/repos/o/r'], usable_by_you: true },
          { ...base, name: 'all', path_prefixes: [], usable_by_you: true },
          {
            ...{ ...base, name: 'theirs', path_prefixes: [], usable_by_you: false },
            reason: 'secret_not_attached_to_you',
          },
          {
            ...{ ...base, name: 'multi', scheme: 'headers', injections: PAIR },
            ...{ path_prefixes: [], usable_by_you: true },
          },
        ],
      },
    });
    expect(JSON.stringify(out)).not.toContain('secret-reason');
  });

  describe('list reason codes', () => {
    const listed = async (over: Record<string, unknown>) => {
      mocks.list.mockResolvedValue([row(over)]);
      const out = await executeSecrets(call('list'));
      return (out as { result: { secrets: Record<string, unknown>[] } }).result.secrets[0];
    };

    it.each([
      ['a secret attached to the caller', { status: 'set', agent_ids: ['a1'] }],
      ['a secret attached to the caller and others', { status: 'set', agent_ids: ['a2', 'a1'] }],
    ])('is usable with no reason for %s', async (_label, over) => {
      const got = await listed(over);
      expect(got).toMatchObject({ usable_by_you: true });
      expect(got).not.toHaveProperty('reason');
    });

    it.each([
      ['secret_not_attached_to_you', { status: 'set', agent_ids: ['a2'] }],
      ['secret_not_attached_to_you', { status: 'set', agent_ids: ['a2', 'a3'] }],
      ['secret_not_attached_to_you', { status: 'set', agent_ids: [] }],
      ['secret_not_set', { status: 'pending', agent_ids: [] }],
      ['secret_not_set', { status: 'pending', agent_ids: ['a1'] }],
      ['secret_revoked', { status: 'revoked', agent_ids: [] }],
      ['secret_revoked', { status: 'revoked', agent_ids: ['a2'] }],
    ])('is unusable with reason %s for %j', async (reason, over) => {
      expect(await listed(over)).toMatchObject({ usable_by_you: false, reason });
    });

    it('never emits the reserved placement reasons from rows without ask_each_time', async () => {
      const reasons = [];
      for (const agent_ids of [[], ['a1'], ['a2']]) {
        for (const status of ['pending', 'set', 'revoked']) {
          reasons.push((await listed({ agent_ids, status }))['reason']);
        }
      }
      for (const reserved of ['root_tainted', 'no_agents_ticked']) {
        expect(reasons).not.toContain(reserved);
      }
    });

    it('reads an empty agent list as nobody (#45 W8), whatever ask_each_time says', async () => {
      const none = { usable_by_you: false, reason: 'secret_not_attached_to_you' };
      expect(await listed({ status: 'set', agent_ids: [] })).toMatchObject(none);
      expect(await listed({ status: 'set', agent_ids: [], ask_each_time: true })).toMatchObject(
        none,
      );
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

  it('maps the trigger conflict of a race to the named text', async () => {
    mocks.list.mockResolvedValue([]);
    mocks.active.mockResolvedValue([]);
    const err = { code: '23505', constraint: 'user_secret_route_conflict', detail: 'winner' };
    mocks.insert.mockRejectedValue(Object.assign(new Error('dup'), err));
    expect(await request()).toEqual({
      ok: false,
      text: expect.stringContaining('api.github.com already has the secret winner'),
    });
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
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.active.mockResolvedValue([]);
  });
  const step = { pool, userId: 'u1', agentId: 'a1', taskId: 't1' };

  it('shapes a result as JSON tool_result content', async () => {
    mocks.list.mockResolvedValue([row()]);
    const { result } = await runSecretsCall(step, { toolUseId: 'tu1', input: {}, action: 'list' });
    expect(result).toMatchObject({ type: 'tool_result', toolUseId: 'tu1', isError: false });
    expect(JSON.parse(result.content as string)).toEqual({
      secrets: [expect.objectContaining({ name: 'github', usable_by_you: false })],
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
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.active.mockResolvedValue([]);
  });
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

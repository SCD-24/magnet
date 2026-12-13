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

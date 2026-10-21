import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { startContextHarness, unique } from './context-harness.js';
import type { ContextHarness } from './context-harness.js';

let h: ContextHarness;

beforeAll(async () => {
  h = await startContextHarness();
});

afterAll(async () => {
  await h.close();
});

describe('BuildContext validation', () => {
  it.each(['userId', 'agentId', 'threadId'] as const)('rejects invalid %s', async (field) => {
    const req = { userId: unique(), agentId: unique(), threadId: unique(), [field]: 'bad' };
    const err = await h.client.buildContext(req).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
  });
});

describe('Q4: BuildContext system user id', () => {
  it('rejects the all-zero user id as InvalidArgument', async () => {
    const req = { userId: '0'.repeat(26), agentId: unique(), threadId: unique() };
    const err = await h.client.buildContext(req).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
  });
});

import { create } from '@bufbuild/protobuf';
import { StrongKeysResponseSchema, type StrongKeysRequest } from '@magnet/guard-proto';
import type { ModelMessage } from '@magnet/runtime-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakePool } from '@magnet/db/testing';
import type { GuardClient } from '../guard/client.js';
import type { ToolContext } from '../activities/tools.js';
import type { BrainClient } from './client.js';
import {
  BEFORE_CALL_DEADLINE_MS,
  loadStrongKeys,
  shapeKeyOf,
  skillLoadedIn,
} from './before-call.js';

function context(brainClient?: BrainClient): ToolContext {
  return {
    ...{ taskId: 't1', userId: 'u1', agentId: 'a1', definitionVersion: 'v1' },
    tools: [
      { modelName: 'skills_read', toolRef: 'skills@1:read' },
      { modelName: 'other', toolRef: 'other@1:x' },
    ] as ToolContext['tools'],
    guardFor: () => ({}) as GuardClient,
    newRequestId: () => 'req1',
    pool: fakePool().pool,
    gateEnforced: () => Promise.resolve(false),
    logger: { warn: vi.fn() },
    ...(brainClient === undefined ? {} : { brainClient }),
  };
}

function keysClient(answer: () => Promise<{ keys: string[] }>) {
  const requests: StrongKeysRequest[] = [];
  const client = {
    strongKeys: (req: StrongKeysRequest) => {
      requests.push(req);
      return answer();
    },
  } as unknown as BrainClient;
  return { client, requests };
}

const keys = (k: string[]) => Promise.resolve(create(StrongKeysResponseSchema, { keys: k }));

afterEach(() => {
  vi.useRealTimers();
});

describe('shapeKeyOf', () => {
  it('matches the memory-engine shape key (brain/keys.ts keyAt shape)', () => {
    expect(shapeKeyOf({ tool: 'computer@1:click', names: ['b', 'a'] })).toBe(
      'computer@1:click\u001f\u001f\u001fa,b',
    );
  });
});

describe('loadStrongKeys', () => {
  it('loads the keys once per context with the task ids', async () => {
    const brain = keysClient(() => keys(['k1']));
    const ctx = context(brain.client);
    await loadStrongKeys(ctx);
    await loadStrongKeys(ctx);
    expect(brain.requests).toHaveLength(1);
    expect(brain.requests[0]).toMatchObject({ userId: 'u1', agentId: 'a1', taskId: 't1' });
    expect([...(ctx.strongKeys ?? [])]).toEqual(['k1']);
  });

  it('leaves no keys without a client', async () => {
    const ctx = context();
    await loadStrongKeys(ctx);
    expect(ctx.strongKeys?.size ?? 0).toBe(0);
  });

  it('fails open with no keys when the client is slower than the deadline', async () => {
    vi.useFakeTimers();
    const ctx = context(keysClient(() => new Promise(() => undefined)).client);
    const run = loadStrongKeys(ctx);
    await vi.advanceTimersByTimeAsync(BEFORE_CALL_DEADLINE_MS);
    await run;
    expect(ctx.strongKeys?.size).toBe(0);
    expect(ctx.logger?.warn).toHaveBeenCalledWith(expect.anything(), 'brain.strong_keys_failed');
  });
});

describe('skillLoadedIn', () => {
  const useOf = (id: string, name: string) => ({ type: 'tool_use' as const, id, name, input: {} });
  const resultOf = (id: string, isError: boolean) => ({
    type: 'tool_result' as const,
    ...{ toolUseId: id, content: 'x', isError },
  });
  const history = (isError: boolean): ModelMessage[] => [
    { role: 'assistant', blocks: [useOf('s1', 'skills_read'), useOf('o1', 'other')] },
    { role: 'user', blocks: [resultOf('s1', isError), resultOf('o1', false)] },
  ];

  it('is true after a skills call with an ok result', () => {
    expect(skillLoadedIn(context(), history(false), [])).toBe(true);
  });

  it('is false when the skills call failed or none was made', () => {
    expect(skillLoadedIn(context(), history(true), [])).toBe(false);
    expect(skillLoadedIn(context(), [], [])).toBe(false);
  });

  it('counts ok results of the current batch', () => {
    const current: ModelMessage[] = [{ role: 'assistant', blocks: [useOf('s1', 'skills_read')] }];
    expect(skillLoadedIn(context(), current, [resultOf('s1', false)])).toBe(true);
  });
});

import { createHash } from 'node:crypto';
import { Code } from '@connectrpc/connect';
import { spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { newUlid } from './admin-common.js';
import { codeOf, ctxOf, logger, loose, runtime } from './test-support.js';
import type { RefInit } from './test-support.js';
import { MAX_ACTIONS_PER_REF, MAX_REFS, createDescribeTools, modelName } from './tool-catalog.js';

describe('modelName', () => {
  it('sanitises, truncates and de-duplicates', () => {
    const used = new Set<string>();
    expect(modelName('My tool__do it', 'a', used)).toBe('My_tool__do_it');
    const long = modelName(`${'x'.repeat(100)}__a`, 'b', used);
    expect(long).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(long.length).toBe(64);
    const dup = modelName('My tool__do it', 'c', used);
    expect(dup).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(dup).not.toBe('My_tool__do_it');
    expect(used.size).toBe(3);
  });
});

describe('modelName collision chains', () => {
  it('keeps names distinct when a suffixed name is already taken', () => {
    const h = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 8);
    const used = new Set<string>();
    const a2 = modelName('foo__bar', 'A@2:bar', used);
    const b = modelName(`foo__bar_${h('A@1:bar')}`, 'B@1:bar', used);
    const a1 = modelName('foo__bar', 'A@1:bar', used);
    expect(new Set([a2, b, a1]).size).toBe(3);
    for (const n of [a2, b, a1]) expect(n).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });
});

describe('DescribeTools validation (no DB)', () => {
  const describeTools = loose(createDescribeTools(undefined as unknown as pg.Pool, logger));
  const user = newUlid();

  it('refuses callers other than agent-runtime', async () => {
    const req = { userId: user, refs: [] };
    expect(await codeOf(describeTools(req, ctxOf(spiffeId('platform-api'))))).toBe(
      Code.PermissionDenied,
    );
  });

  it('rejects bad user ids and oversized requests', async () => {
    expect(await codeOf(describeTools({ userId: 'x', refs: [] }, runtime))).toBe(
      Code.InvalidArgument,
    );
    const many = Array.from({ length: MAX_REFS + 1 }, (): RefInit => ({
      toolId: 't',
      version: 1,
      actions: [],
    }));
    expect(await codeOf(describeTools({ userId: user, refs: many }, runtime))).toBe(
      Code.InvalidArgument,
    );
    const actions = Array.from({ length: MAX_ACTIONS_PER_REF + 1 }, (_, i) => `a${i}`);
    const refs = [{ toolId: 't', version: 1, actions }];
    expect(await codeOf(describeTools({ userId: user, refs }, runtime))).toBe(Code.InvalidArgument);
  });

  it('accepts as many actions per ref as an agent grant may list', async () => {
    // AGENT_TOOLS_MAX_ACTIONS in @magnet/api-contract; the computer tool lists 17.
    const grantMaxActions = 20;
    expect(MAX_ACTIONS_PER_REF).toBeGreaterThanOrEqual(grantMaxActions);
    const actions = Array.from({ length: grantMaxActions }, (_, i) => `a${i}`);
    const refs = [{ toolId: 'a@b', version: 1, actions }];
    expect(await describeTools({ userId: user, refs }, runtime)).toEqual({ tools: [] });
  });

  it('returns nothing without querying when all refs are malformed', async () => {
    const refs = [{ toolId: 'a@b', version: 1, actions: ['x'] }];
    expect(await describeTools({ userId: user, refs }, runtime)).toEqual({ tools: [] });
  });
});

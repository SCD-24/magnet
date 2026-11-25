import { describe, expect, it } from 'vitest';
import { ConnectError } from '@connectrpc/connect';
import type pg from 'pg';
import { normalizeHandle, renameHandle } from './handles.js';

describe('normalizeHandle', () => {
  it('lowercases and validates', () => {
    expect(normalizeHandle('@Abc-12')).toBe('@abc-12');
    for (const bad of ['abc', '@a', '@-ab', '@ab-', '@a_b', `@${'a'.repeat(40)}`]) {
      expect(() => normalizeHandle(bad)).toThrow(ConnectError);
    }
  });
});

describe('renameHandle', () => {
  it('is a no-op that touches nothing when the handle is unchanged', async () => {
    const queries: string[] = [];
    const client = { query: (sql: string) => queries.push(sql) } as unknown as pg.PoolClient;
    const agent = { id: 'a', owner_id: 'o', handle: '@abc-12' };
    expect(await renameHandle(client, agent, '@ABC-12')).toBe('@abc-12');
    expect(queries).toEqual([]);
  });
});

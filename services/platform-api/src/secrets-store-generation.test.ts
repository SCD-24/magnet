import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { hostGeneration } from './secrets-store.js';

const MICROS_2026 = '1781000000000000';
const AT = { user_id: '01HZX3K9Q2M8R5T7V0W4Y6B1CD', host: 'api.github.com' };

function clientAnswering(generation: string | undefined) {
  const query = vi
    .fn()
    .mockResolvedValue({ rows: generation === undefined ? [] : [{ generation }] });
  return { client: { query } as unknown as pg.PoolClient, query };
}

describe('hostGeneration', () => {
  it('answers the generation the database stored, exactly, as a bigint', async () => {
    const { client } = clientAnswering(MICROS_2026);
    await expect(hostGeneration(client, AT)).resolves.toBe(BigInt(MICROS_2026));
  });

  it('is the larger of the clock and the last generation plus one, kept per (user, host)', async () => {
    const { client, query } = clientAnswering(MICROS_2026);
    await hostGeneration(client, AT);
    const [sql, params] = query.mock.calls[0] ?? [];
    expect(String(sql)).toContain('clock_timestamp()');
    expect(String(sql)).toContain('GREATEST(EXCLUDED.generation, g.generation + 1)');
    expect(params).toEqual([AT.user_id, AT.host]);
  });

  it('never answers zero, which the gateway reads as "write unconditionally"', async () => {
    const { client } = clientAnswering(undefined);
    await expect(hostGeneration(client, AT)).resolves.toBeGreaterThan(0n);
  });
});

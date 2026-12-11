import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { hostGeneration } from './secrets-store.js';

const MICROS_2026 = '1781000000000000';

function clientAnswering(generation: string | undefined) {
  const query = vi
    .fn()
    .mockResolvedValue({ rows: generation === undefined ? [] : [{ generation }] });
  return { client: { query } as unknown as pg.PoolClient, query };
}

describe('hostGeneration', () => {
  it('reads the database clock in microseconds, exactly, as a bigint', async () => {
    const { client, query } = clientAnswering(MICROS_2026);
    await expect(hostGeneration(client)).resolves.toBe(BigInt(MICROS_2026));
    expect(String(query.mock.calls[0]?.[0])).toContain('clock_timestamp()');
  });

  it('never answers zero, which the gateway reads as "write unconditionally"', async () => {
    const { client } = clientAnswering(undefined);
    await expect(hostGeneration(client)).resolves.toBeGreaterThan(0n);
  });
});

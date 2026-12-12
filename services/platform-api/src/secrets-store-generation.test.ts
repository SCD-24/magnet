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
  it('answers the number the database handed out, exactly, as a bigint', async () => {
    const { client } = clientAnswering(MICROS_2026);
    await expect(hostGeneration(client)).resolves.toBe(BigInt(MICROS_2026));
  });

  it('takes the number from the sequence, which a rollback does not undo (#127)', async () => {
    const { client, query } = clientAnswering(MICROS_2026);
    await hostGeneration(client);
    expect(query).toHaveBeenCalledTimes(1);
    const sql = String(query.mock.calls[0]?.[0]);
    expect(sql).toContain("nextval('runtime.user_secret_generation_seq')");
    // Not a column of a row the transaction writes: that would roll back with it.
    expect(sql).not.toContain('user_secret_host_generation');
  });

  it('keeps no number of its own: every call asks the database', async () => {
    const { client, query } = clientAnswering(MICROS_2026);
    await hostGeneration(client);
    await hostGeneration(client);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('never answers zero, which the gateway reads as "write unconditionally"', async () => {
    const { client } = clientAnswering(undefined);
    await expect(hostGeneration(client)).resolves.toBeGreaterThan(0n);
  });
});

import { withUserContext } from '@magnet/db';
import { VmState } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sleepAgentVms } from './account-erasure-vms.js';
import type { ErasureComputerClient } from './account-erasure-vms.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

/**
 * Which agents the VM stop asks about, as runtime_service: the event user's own agents only. The
 * unit tests use a fake pool, so only this proves registry.agent's RLS and the owner filter.
 */
describe.skipIf(!DATABASE_URL)('account erasure VM stop against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userId, otherUser, agentA, agentB, otherAgent] = [ulid(), ulid(), ulid(), ulid(), ulid()];

  beforeAll(async () => {
    for (const [owner, agents] of [
      [userId, [agentA, agentB]],
      [otherUser, [otherAgent]],
    ] as const) {
      await withUserContext(admin, owner, async (c) => {
        await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          owner,
          `vm-${owner}`,
        ]);
        for (const id of agents) {
          await c.query(
            `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
            [id, owner],
          );
        }
      });
    }
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  it(
    "asks about the user's agents only, pauses the running VMs, and reads no other user's agent",
    async () => {
      const states: Record<string, VmState> = {
        [agentA]: VmState.RUNNING,
        [agentB]: VmState.HIBERNATED,
        [otherAgent]: VmState.RUNNING,
      };
      const getStatus = vi.fn(({ agentId }: { agentId: string }) =>
        Promise.resolve({ state: states[agentId] }),
      );
      const sleep = vi.fn<(req: { agentId: string }, o: unknown) => Promise<object>>(() =>
        Promise.resolve({}),
      );
      const computer = { getStatus, sleep } as unknown as ErasureComputerClient;
      const deps = { pool: runtime, logger: createLogger('test', 'silent') };
      const result = await sleepAgentVms(deps, computer, userId);
      expect(result).toEqual({ paused: 1, failed: 0 });
      expect(getStatus.mock.calls.map((c) => c[0].agentId)).toEqual([agentA, agentB].sort());
      expect(sleep.mock.calls.map((c) => c[0].agentId)).toEqual([agentA]);
    },
    TIMEOUT_MS,
  );
});

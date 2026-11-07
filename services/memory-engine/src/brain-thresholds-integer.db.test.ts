/**
 * BrainAdmin LockThreshold value rules over real Postgres RLS (needs a migrated `DATABASE_URL`;
 * skipped without it): whole-number tunables reject a fraction, the rate accepts one.
 */
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { createPool, withUserContext } from '@magnet/db';
import { createLogger, peerSpiffeId, spiffeId } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { createBrainAdminHandlers } from './brain-admin.js';

const databaseUrl = process.env.DATABASE_URL;
const logger = createLogger('memory-engine-brain-thresholds-integer-test', 'silent');
const platform = {
  values: createContextValues().set(peerSpiffeId, spiffeId('platform-api')),
} as HandlerContext;

describe.skipIf(databaseUrl === undefined)(
  'LockThreshold whole numbers (requires DATABASE_URL)',
  () => {
    const pool = createPool(databaseUrl ?? '');
    const h = createBrainAdminHandlers(pool, logger);
    const users: string[] = [];
    const newUser = (): string => {
      users.push(ulid());
      return users.at(-1)!;
    };

    afterAll(async () => {
      for (const u of users) {
        await withUserContext(pool, u, async (c) => {
          await c.query('SET LOCAL ROLE brain_writer');
          await c.query('DELETE FROM brain.threshold_change');
          await c.query('DELETE FROM brain.threshold');
        });
      }
      await pool.end();
    });

    it('rejects a fractional retestOneIn and stores nothing', async () => {
      const userId = newUser();
      const err = await h.lockThreshold({ userId, name: 'retestOneIn', value: 5.3 }, platform).then(
        () => undefined,
        (e: unknown) => ConnectError.from(e),
      );
      expect(err?.code).toBe(Code.InvalidArgument);
      const { thresholds } = await h.listThresholds({ userId }, platform);
      expect(thresholds.find((t) => t.name === 'retestOneIn')).toMatchObject({
        value: 10,
        locked: false,
      });
    });

    it('locks retestOneIn at a whole number', async () => {
      const row = await h.lockThreshold(
        { userId: newUser(), name: 'retestOneIn', value: 7 },
        platform,
      );
      expect([row.value, row.locked]).toEqual([7, true]);
    });

    it('locks surpriseSuccessRate at a fraction', async () => {
      const row = await h.lockThreshold(
        { userId: newUser(), name: 'surpriseSuccessRate', value: 0.85 },
        platform,
      );
      expect([row.value, row.locked]).toEqual([0.85, true]);
    });
  },
);

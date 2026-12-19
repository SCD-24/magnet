import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  PG_CHECK_VIOLATION,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const FILE = '0344_computer_vm_home_disk_placement.sql';

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const VM_SQL = `INSERT INTO computer.vm (id, user_id, kind, agent_id, state, image_version)
  VALUES ($1, $2, 'shared', NULL, 'hibernated', 'img-1')`;
const SET_SQL = `UPDATE computer.vm SET pinned_node_id = $2, disk_generation = $3,
  lease_epoch = $4, durable_disk_ref = $5, durable_disk_generation = $6 WHERE id = $1`;

const vmId = fixture('HV1');

/** The constraints 0344 owns, sorted as the query returns them. Exactly one of each must exist. */
const CONSTRAINTS = [
  'vm_disk_generation_nonneg',
  'vm_durable_disk_generation_nonneg',
  'vm_durable_disk_not_ahead',
  'vm_durable_disk_pair',
  'vm_durable_disk_ref_nonempty',
  'vm_lease_epoch_nonneg',
  'vm_pinned_node_id_nonempty',
];

/** Seed user A and one shared VM, as computer_service, then stay in that role. */
async function seed(c: pg.Client): Promise<void> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `hd-${A}`]);
  await c.query('SET LOCAL ROLE computer_service');
  await c.query(VM_SQL, [vmId, A]);
}

type Row = {
  pinned_node_id: string | null;
  disk_generation: string;
  lease_epoch: string;
  durable_disk_ref: string | null;
  durable_disk_generation: string | null;
};

const read = async (c: pg.Client): Promise<Row> =>
  (
    await c.query<Row>(
      `SELECT pinned_node_id, disk_generation, lease_epoch, durable_disk_ref,
              durable_disk_generation FROM computer.vm WHERE id = $1`,
      [vmId],
    )
  ).rows[0] as Row;

describe.skipIf(!dbUrl)('computer.vm home-disk placement (0344, integration)', () => {
  it('gives a new row no pin, generation 0, epoch 0 and no durable copy', async () => {
    await inTx(async (c) => {
      await seed(c);
      expect(await read(c)).toEqual({
        pinned_node_id: null,
        disk_generation: '0',
        lease_epoch: '0',
        durable_disk_ref: null,
        durable_disk_generation: null,
      });
    });
  });

  it('lets computer_service pin a node and record a durable copy', async () => {
    await inTx(async (c) => {
      await seed(c);
      const up = await c.query(SET_SQL, [vmId, 'node-a', 3, 2, 'disks/vm1/g3.enc', 2]);
      expect(up.rowCount).toBe(1);
      expect(await read(c)).toEqual({
        pinned_node_id: 'node-a',
        disk_generation: '3',
        lease_epoch: '2',
        durable_disk_ref: 'disks/vm1/g3.enc',
        durable_disk_generation: '2',
      });
    });
  });

  it('keeps the tenant policy: another tenant cannot change the placement', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, fixture('HOTHER'));
      const up = await c.query(SET_SQL, [vmId, 'node-x', 1, 1, null, null]);
      expect(up.rowCount).toBe(0);
      await asTenant(c, A);
      expect((await read(c)).pinned_node_id).toBeNull();
    });
  });

  it('rejects an empty node id, an empty ref and negative counters', async () => {
    await inTx(async (c) => {
      await seed(c);
      const bad: unknown[][] = [
        [vmId, '', 0, 0, null, null],
        [vmId, null, -1, 0, null, null],
        [vmId, null, 0, -1, null, null],
        [vmId, null, 1, 0, '', 0],
        [vmId, null, 1, 0, 'k', -1],
      ];
      for (const params of bad) {
        await expectDenied(c, SET_SQL, params, PG_CHECK_VIOLATION);
      }
    });
  });

  it('sets the durable ref and its generation together, never ahead of the disk', async () => {
    await inTx(async (c) => {
      await seed(c);
      await expectDenied(c, SET_SQL, [vmId, null, 5, 0, 'k', null], PG_CHECK_VIOLATION);
      await expectDenied(c, SET_SQL, [vmId, null, 5, 0, null, 4], PG_CHECK_VIOLATION);
      await expectDenied(c, SET_SQL, [vmId, null, 4, 0, 'k', 5], PG_CHECK_VIOLATION);
      const ok = await c.query(SET_SQL, [vmId, null, 5, 0, 'k', 5]);
      expect(ok.rowCount).toBe(1);
    });
  });

  it('re-applies cleanly, twice in a row, and keeps the data and the constraints', async () => {
    await inTx(async (c) => {
      await c.query('RESET ROLE');
      const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');
      await seed(c);
      await c.query(SET_SQL, [vmId, 'node-a', 3, 2, 'k', 3]);
      await c.query('RESET ROLE');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      await c.query('SET LOCAL ROLE computer_service');
      expect((await read(c)).pinned_node_id).toBe('node-a');
      await expectDenied(c, SET_SQL, [vmId, '', 3, 2, 'k', 3], PG_CHECK_VIOLATION);
      const named = await c.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint
         WHERE conrelid = 'computer.vm'::regclass AND conname = ANY($1) ORDER BY conname`,
        [CONSTRAINTS],
      );
      expect(named.rows.map((r) => r.conname)).toEqual(CONSTRAINTS);
    });
  });
});

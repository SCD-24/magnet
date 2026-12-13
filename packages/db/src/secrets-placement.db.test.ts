import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { migrationsDir } from './migrate.js';
import { secretsPlacement } from './secrets.js';

const MIGRATIONS = ['0332_secrets_placement.sql', '0335_shared_computer_needs_window.sql'];
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const VM_SQL = `INSERT INTO computer.vm (id, user_id, kind, agent_id, state, image_version)
  VALUES ($1, $2, 'shared', null, 'running', 'img-1')`;
const SETTINGS_SQL = `INSERT INTO computer.agent_settings (user_id, agent_id, isolated, root_enabled)
  VALUES ($1, $2, $3, $4)`;

const a1 = fixture('P1');
const a2 = fixture('P2');
const b1 = fixture('P3');
const SHARED_A = fixture('PS1');
const SHARED_B = fixture('PS2');

/** Users A (agents a1, a2, a shared VM) and B (agent b1, a shared VM), seeded as the owners do. */
async function seed(c: pg.Client): Promise<void> {
  for (const [user, agents] of [
    [A, [a1, a2]],
    [B, [b1]],
  ] as const) {
    await asTenant(c, user);
    await c.query(USER_SQL, [user, `sp-${user}`]);
    for (const agent of agents) await c.query(AGENT_SQL, [agent, user]);
  }
  await c.query('SET LOCAL ROLE computer_service');
  await asTenant(c, A);
  await c.query(VM_SQL, [SHARED_A, A]);
  await asTenant(c, B);
  await c.query(VM_SQL, [SHARED_B, B]);
  await c.query('RESET ROLE');
}

/** Sets a setting row of `user` as the computer service does. */
async function setting(
  c: pg.Client,
  user: string,
  agent: string,
  flags: { isolated?: boolean; root?: boolean },
): Promise<void> {
  await c.query('SET LOCAL ROLE computer_service');
  await asTenant(c, user);
  await c.query(SETTINGS_SQL, [user, agent, flags.isolated ?? false, flags.root ?? false]);
  await c.query('RESET ROLE');
}

/** What the secrets web tier's role is told for `user`. */
async function placementOf(c: pg.Client, user: string): ReturnType<typeof secretsPlacement> {
  await asTenant(c, user);
  await c.query('SET LOCAL ROLE platform_api_secrets');
  try {
    return await secretsPlacement(c);
  } finally {
    await c.query('RESET ROLE');
  }
}

describe.skipIf(!dbUrl)(
  'computer.secrets_placement, migrations 0332 and 0335 (integration)',
  () => {
    it('reports the shared computer with no root and nobody isolated', async () => {
      await inTx(async (c) => {
        await seed(c);
        expect(await placementOf(c, A)).toEqual({
          sharedVm: SHARED_A,
          rootNow: false,
          rootBefore: false,
          isolatedAgents: [],
        });
      });
    });

    it('reports root on now for a non-isolated agent, and not for an isolated one', async () => {
      await inTx(async (c) => {
        await seed(c);
        await setting(c, A, a1, { isolated: true, root: true });
        expect((await placementOf(c, A))?.rootNow).toBe(false);
        await setting(c, A, a2, { root: true });
        const got = await placementOf(c, A);
        expect(got?.rootNow).toBe(true);
        expect(got?.isolatedAgents).toEqual([a1]);
      });
    });

    it('reports root used before even with root off now', async () => {
      await inTx(async (c) => {
        await seed(c);
        await c.query('SET LOCAL ROLE computer_service');
        await asTenant(c, A);
        await c.query('UPDATE computer.vm SET root_tainted = true WHERE id = $1', [SHARED_A]);
        await c.query('RESET ROLE');
        const got = await placementOf(c, A);
        expect(got?.rootBefore).toBe(true);
        expect(got?.rootNow).toBe(false);
      });
    });

    it("answers for the session tenant only: another user's computers change nothing", async () => {
      await inTx(async (c) => {
        await seed(c);
        await setting(c, B, b1, { isolated: true, root: true });
        expect(await placementOf(c, A)).toEqual({
          sharedVm: SHARED_A,
          rootNow: false,
          rootBefore: false,
          isolatedAgents: [],
        });
        expect((await placementOf(c, B))?.isolatedAgents).toEqual([b1]);
      });
    });

    it('returns no row with no tenant set', async () => {
      await inTx(async (c) => {
        await seed(c);
        await c.query("SELECT set_config('app.user_id', '', true)");
        await c.query('SET LOCAL ROLE platform_api_secrets');
        expect(await secretsPlacement(c)).toBeNull();
      });
    });

    it('gives the web tier the function and still no read of the computer tables', async () => {
      await inTx(async (c) => {
        await seed(c);
        await asTenant(c, A);
        await c.query('SET LOCAL ROLE platform_api_secrets');
        for (const sql of ['SELECT 1 FROM computer.vm', 'SELECT 1 FROM computer.agent_settings']) {
          await expectDenied(c, sql, [], PG_INSUFFICIENT_PRIVILEGE);
        }
      });
    });

    it('is not callable by other service roles or PUBLIC', async () => {
      await inTx(async (c) => {
        await seed(c);
        await asTenant(c, A);
        for (const role of ['agent_worker_secrets', 'platform_api_reader']) {
          await c.query(`SET LOCAL ROLE ${role}`);
          await expectDenied(
            c,
            'SELECT * FROM computer.secrets_placement()',
            [],
            PG_INSUFFICIENT_PRIVILEGE,
          );
          await c.query('RESET ROLE');
        }
      });
    });

    it('can be applied twice: the second run changes nothing', async () => {
      await inTx(async (c) => {
        for (const file of MIGRATIONS) {
          const sql = await readFile(resolve(migrationsDir, file), 'utf8');
          await reapplyMigrationSql(c, sql);
          await reapplyMigrationSql(c, sql);
        }
        await seed(c);
        expect((await placementOf(c, A))?.sharedVm).toBe(SHARED_A);
      });
    });
  },
);

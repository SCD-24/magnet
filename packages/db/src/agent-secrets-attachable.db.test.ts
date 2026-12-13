import { readFileSync } from 'node:fs';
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
import { agentSecretsAttachable } from './secrets.js';

const MIGRATIONS = ['0328_agent_secrets_attachable.sql', '0335_shared_computer_needs_window.sql'];
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const VM_SQL = `INSERT INTO computer.vm (id, user_id, kind, agent_id, state, image_version)
  VALUES ($1, $2, $3, $4, 'running', 'img-1')`;
const SETTINGS_SQL = `INSERT INTO computer.agent_settings (user_id, agent_id, isolated, root_enabled)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (user_id, agent_id) DO UPDATE SET isolated = EXCLUDED.isolated, root_enabled = EXCLUDED.root_enabled`;
const CALL = 'SELECT computer.agent_secrets_attachable($1::text::public.ulid) AS ok';

/** The cases the Guard's own test (`check_placement.rs`) reads too, so the two rules cannot drift. */
interface Vector {
  name: string;
  agent: { isolated: boolean; root: boolean };
  others: { isolated: boolean; root: boolean }[];
  shared_tainted: boolean;
  attachable: boolean;
  /** The warning fact, which `computer.secrets_placement` reports; never changes `attachable`. */
  shared_root: boolean;
}
const VECTORS = JSON.parse(
  readFileSync(
    new URL(
      '../../../services/policy-guard/testdata/attached-secrets-vectors.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as { cases: Vector[] };

const a1 = fixture('A1');
const a2 = fixture('A2');
const b1 = fixture('B1');
const SHARED_A = fixture('S1');
const SHARED_B = fixture('S2');

/** Users A (agents a1, a2, shared VM) and B (agent b1, shared VM), seeded as the owners do. */
async function seed(c: pg.Client): Promise<void> {
  for (const [user, agents] of [
    [A, [a1, a2]],
    [B, [b1]],
  ] as const) {
    await asTenant(c, user);
    await c.query(USER_SQL, [user, `asa-${user}`]);
    for (const agent of agents) await c.query(AGENT_SQL, [agent, user]);
  }
  await c.query('SET LOCAL ROLE computer_service');
  await asTenant(c, A);
  await c.query(VM_SQL, [SHARED_A, A, 'shared', null]);
  await asTenant(c, B);
  await c.query(VM_SQL, [SHARED_B, B, 'shared', null]);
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

/** What the secrets tool's role is told for `agent` of `user`. */
async function asked(c: pg.Client, user: string, agent: string): Promise<boolean> {
  await asTenant(c, user);
  await c.query('SET LOCAL ROLE agent_worker_secrets');
  try {
    return await agentSecretsAttachable(c, agent);
  } finally {
    await c.query('RESET ROLE');
  }
}

describe.skipIf(!dbUrl)('computer.agent_secrets_attachable, migration 0335 (integration)', () => {
  it('is false on a calm shared computer: a ticked secret needs a window there (#45)', async () => {
    await inTx(async (c) => {
      await seed(c);
      expect(await asked(c, A, a1)).toBe(false);
    });
  });

  it('is false for a ticked agent while another agent on the shared computer has root (#24)', async () => {
    await inTx(async (c) => {
      await seed(c);
      await setting(c, A, a2, { root: true });
      expect(await asked(c, A, a1)).toBe(false);
      expect(await asked(c, A, a2)).toBe(false);
    });
  });

  it('is false after root was used on the shared computer, even with root off now', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await asTenant(c, A);
      await c.query('UPDATE computer.vm SET root_tainted = true WHERE id = $1', [SHARED_A]);
      await c.query('RESET ROLE');
      expect(await asked(c, A, a1)).toBe(false);
    });
  });

  it('is true for an agent with its own computer, whatever the shared one is', async () => {
    await inTx(async (c) => {
      await seed(c);
      await setting(c, A, a1, { isolated: true });
      await setting(c, A, a2, { root: true });
      expect(await asked(c, A, a1)).toBe(true);
      expect(await asked(c, A, a2)).toBe(false);
    });
  });

  it('is true for an agent with its own computer, and false for one on the calm shared computer next to it', async () => {
    await inTx(async (c) => {
      await seed(c);
      await setting(c, A, a2, { isolated: true, root: true });
      expect(await asked(c, A, a2)).toBe(true);
      expect(await asked(c, A, a1)).toBe(false);
    });
  });

  it("answers for the session tenant only: another user's root changes nothing", async () => {
    await inTx(async (c) => {
      await seed(c);
      await setting(c, B, b1, { root: true, isolated: true });
      expect(await asked(c, B, b1)).toBe(true);
      expect(await asked(c, A, a1)).toBe(false);
      // A's agent id asked from B's session is judged on B's computers, never A's.
      await setting(c, A, a1, { isolated: true });
      expect(await asked(c, A, a1)).toBe(true);
      await c.query('SET LOCAL ROLE computer_service');
      await asTenant(c, B);
      await c.query('UPDATE computer.agent_settings SET root_enabled = false WHERE agent_id = $1', [
        b1,
      ]);
      await c.query('RESET ROLE');
      expect(await asked(c, B, a1)).toBe(false);
    });
  });

  it('fails closed with no tenant set', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query("SELECT set_config('app.user_id', '', true)");
      await c.query('SET LOCAL ROLE agent_worker_secrets');
      expect((await c.query<{ ok: boolean }>(CALL, [a1])).rows[0]?.ok).toBe(false);
    });
  });

  it('gives the worker role one boolean and still no read of the computer tables', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE agent_worker_secrets');
      for (const sql of [
        'SELECT 1 FROM computer.vm',
        'SELECT 1 FROM computer.agent_settings',
        'UPDATE computer.agent_settings SET root_enabled = false',
      ]) {
        await expectDenied(c, sql, [], PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('is not callable by other service roles or PUBLIC', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, A);
      for (const role of ['platform_api_secrets', 'computer_service']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(c, CALL, [a1], PG_INSUFFICIENT_PRIVILEGE);
        await c.query('RESET ROLE');
      }
    });
  });

  it.each(VECTORS.cases.map((v) => [v.name, v] as const))(
    'answers the shared vector: %s',
    async (_name, v) => {
      await inTx(async (c) => {
        await seed(c);
        await setting(c, A, a1, { isolated: v.agent.isolated, root: v.agent.root });
        // a2 stands for the first other agent; the seed has no more, which no vector needs.
        expect(v.others.length).toBeLessThanOrEqual(1);
        const [other] = v.others;
        if (other) await setting(c, A, a2, { isolated: other.isolated, root: other.root });
        await c.query('SET LOCAL ROLE computer_service');
        await asTenant(c, A);
        await c.query('UPDATE computer.vm SET root_tainted = $2 WHERE id = $1', [
          SHARED_A,
          v.shared_tainted,
        ]);
        await c.query('RESET ROLE');
        expect(await asked(c, A, a1)).toBe(v.attachable);
      });
    },
  );

  it('can be applied twice: the second run changes nothing', async () => {
    await inTx(async (c) => {
      for (const file of MIGRATIONS) {
        const sql = await readFile(resolve(migrationsDir, file), 'utf8');
        await reapplyMigrationSql(c, sql);
        await reapplyMigrationSql(c, sql);
      }
      await seed(c);
      expect(await asked(c, A, a1)).toBe(false);
      await setting(c, A, a1, { isolated: true });
      expect(await asked(c, A, a1)).toBe(true);
    });
  });
});

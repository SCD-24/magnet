import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_CHECK_VIOLATION,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  randomUlid,
} from './__fixtures__/db.js';

/**
 * registry.erasure_verify (0346, 0347): the stage 10 count of the user's computer.vm rows, the
 * rewind to before stage 3 via registry.erasure_stage_rank(), the gate-scoped verify_write RLS
 * policy, and the refusals. It never sets db_verified (the other schemas have no count yet), which
 * the tests pin.
 */

const ORDERED_STAGES = [
  'rechecked',
  'secrets_done',
  'agents_done',
  'files_done',
  'objects_done',
  'memory_done',
  'rows_done',
  'user_deleted',
  'caches_waited',
  'db_verified',
  'vault_verified',
  'identity_pending',
  'identity_done',
] as const;

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const VM_SQL = `INSERT INTO computer.vm (id, user_id, kind, agent_id, state, image_version)
  VALUES ($1, $2, $3, $4, 'running', 'img-1')`;
const VERIFY_SQL = 'SELECT registry.erasure_verify($1) AS result';

interface VerifyResult {
  counts: Record<string, number>;
  rewound: boolean;
  inventory_complete: boolean;
}

const agentA = fixture('EA');
const agentB = fixture('EB');

/** Users A and B with one agent each (as the migrator). */
async function seedUsers(c: pg.Client): Promise<void> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `ev-${A}`]);
  await c.query(AGENT_SQL, [agentA, A]);
  await asTenant(c, B);
  await c.query(USER_SQL, [B, `ev-${B}`]);
  await c.query(AGENT_SQL, [agentB, B]);
}

/** The VMs of a user, as computer-runtime creates them: a shared one, and an isolated one per agent. */
async function seedVms(c: pg.Client, user: string, agent: string | null): Promise<void> {
  await asTenant(c, user);
  await c.query('SET LOCAL ROLE computer_service');
  await c.query(VM_SQL, [randomUlid(), user, 'shared', null]);
  if (agent) await c.query(VM_SQL, [randomUlid(), user, 'isolated', agent]);
  await c.query('RESET ROLE');
}

/** An erasure request as the worker leaves it; the migrator may write state and stage. */
async function seedRequest(
  c: pg.Client,
  user: string,
  state: string,
  stage: string | null,
  graceOver = true,
): Promise<string> {
  const id = randomUlid();
  await asTenant(c, user);
  const [requested, grace] = graceOver
    ? ["now() - interval '20 days'", "now() - interval '5 days'"]
    : ['now()', "now() + interval '14 days'"];
  await c.query(
    `INSERT INTO registry.erasure_request
       (id, user_id, reauth_at, requested_at, grace_until, state, stage, cancelled_at)
     VALUES ($1, $2, now(), ${requested}, ${grace}, $3, $4,
             CASE WHEN $3 = 'cancelled' THEN now() END)`,
    [id, user, state, stage],
  );
  return id;
}

/** Calls registry.erasure_verify as its one grantee, registry_owner, with no tenant context. */
async function verify(c: pg.Client, requestId: string): Promise<VerifyResult> {
  await c.query("SELECT set_config('app.user_id', '', true)");
  await c.query('SET LOCAL ROLE registry_owner');
  try {
    const r = await c.query<{ result: VerifyResult }>(VERIFY_SQL, [requestId]);
    return r.rows[0]!.result;
  } finally {
    await c.query('RESET ROLE');
  }
}

/** Runs an UPDATE on registry.erasure_request as registry_owner with no tenant context. */
async function ownerCrossTenantUpdate(
  c: pg.Client,
  sql: string,
  params: unknown[],
): Promise<number> {
  await c.query("SELECT set_config('app.user_id', '', true)");
  await c.query('SET LOCAL ROLE registry_owner');
  try {
    const r = await c.query(sql, params);
    return r.rowCount ?? 0;
  } finally {
    await c.query('RESET ROLE');
  }
}

/** The stage of a request, read as the migrator under the user's tenant. */
async function stageOf(c: pg.Client, user: string, requestId: string): Promise<string | null> {
  await asTenant(c, user);
  const r = await c.query<{ stage: string | null }>(
    'SELECT stage FROM registry.erasure_request WHERE id = $1',
    [requestId],
  );
  return r.rows[0]!.stage;
}

describe.skipIf(!dbUrl)('registry.erasure_verify (0346, integration)', () => {
  it('counts both VM kinds of the request user only, and rewinds a request past stage 3', async () => {
    await inTx(async (c) => {
      await seedUsers(c);
      await seedVms(c, A, agentA);
      await seedVms(c, B, agentB);
      const req = await seedRequest(c, A, 'running', 'rows_done');

      const result = await verify(c, req);
      expect(result).toEqual({
        counts: { 'computer.vm': 2 },
        rewound: true,
        inventory_complete: false,
      });
      expect(await stageOf(c, A, req)).toBe('secrets_done');
    });
  });

  it.each(['agents_done', 'files_done', 'caches_waited', 'identity_done'])(
    'rewinds from %s while a VM row is left',
    async (stage) => {
      await inTx(async (c) => {
        await seedUsers(c);
        await seedVms(c, A, null);
        const req = await seedRequest(c, A, 'running', stage);
        expect((await verify(c, req)).rewound).toBe(true);
        expect(await stageOf(c, A, req)).toBe('secrets_done');
      });
    },
  );

  it.each([null, 'rechecked', 'secrets_done'])(
    'does not move a request at stage %s (stage 3 has not completed)',
    async (stage) => {
      await inTx(async (c) => {
        await seedUsers(c);
        await seedVms(c, A, agentA);
        const req = await seedRequest(c, A, 'running', stage);
        const result = await verify(c, req);
        expect(result.counts['computer.vm']).toBe(2);
        expect(result.rewound).toBe(false);
        expect(await stageOf(c, A, req)).toBe(stage);
      });
    },
  );

  it('answers 0 and changes nothing once the user has no VM row, and never sets db_verified', async () => {
    await inTx(async (c) => {
      await seedUsers(c);
      await seedVms(c, B, agentB);
      const req = await seedRequest(c, A, 'running', 'caches_waited');

      const result = await verify(c, req);
      expect(result).toEqual({
        counts: { 'computer.vm': 0 },
        rewound: false,
        inventory_complete: false,
      });
      expect(await stageOf(c, A, req)).toBe('caches_waited');
    });
  });

  it('refuses a request that is pending, cancelled, done, inside its grace period, or unknown', async () => {
    await inTx(async (c) => {
      await seedUsers(c);
      await seedVms(c, A, null);
      const refused = [
        await seedRequest(c, A, 'cancelled', 'agents_done'),
        await seedRequest(c, A, 'done', 'identity_done'),
        randomUlid(),
      ];
      for (const id of refused) {
        await c.query('SET LOCAL ROLE registry_owner');
        await expectDenied(c, VERIFY_SQL, [id], PG_INSUFFICIENT_PRIVILEGE);
        await c.query('RESET ROLE');
      }
    });
    await inTx(async (c) => {
      await seedUsers(c);
      await seedVms(c, A, null);
      const inGrace = await seedRequest(c, A, 'running', 'agents_done', false);
      await c.query('SET LOCAL ROLE registry_owner');
      await expectDenied(c, VERIFY_SQL, [inGrace], PG_INSUFFICIENT_PRIVILEGE);
      await c.query('RESET ROLE');
      expect(await stageOf(c, A, inGrace)).toBe('agents_done');
    });
  });

  it('is executable by registry_owner only: no service role may call it', async () => {
    await inTx(async (c) => {
      await seedUsers(c);
      await seedVms(c, A, null);
      const req = await seedRequest(c, A, 'running', 'agents_done');
      for (const role of ['registry_service', 'computer_service', 'platform_api_erasure']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(c, VERIFY_SQL, [req], PG_INSUFFICIENT_PRIVILEGE);
        await c.query('RESET ROLE');
      }
      expect(await stageOf(c, A, req)).toBe('agents_done');
    });
  });
});

describe.skipIf(!dbUrl)('erasure_stage_rank and verify_write hardening (0347, integration)', () => {
  it('ranks every section 4 stage 1..13 in order and returns null for unknown or null (#201)', async () => {
    await inTx(async (c) => {
      const sql = 'SELECT registry.erasure_stage_rank($1) AS rank';
      for (let i = 0; i < ORDERED_STAGES.length; i += 1) {
        const r = await c.query<{ rank: number | null }>(sql, [ORDERED_STAGES[i]]);
        expect(r.rows[0]?.rank).toBe(i + 1);
      }
      for (const bad of [null, '', 'unknown_stage', 'AGENTS_DONE']) {
        const r = await c.query<{ rank: number | null }>(sql, [bad]);
        expect(r.rows[0]?.rank).toBeNull();
      }
    });
  });

  it('rejects unknown stage strings via CHECK while allowing platform_api_erasure inserts (#201)', async () => {
    await inTx(async (c) => {
      await seedUsers(c);
      await expectDenied(
        c,
        `INSERT INTO registry.erasure_request (id, user_id, reauth_at, stage)
         VALUES ($1, $2, now(), 'bogus_stage')`,
        [randomUlid(), A],
        PG_CHECK_VIOLATION,
      );
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_erasure');
      await c.query(
        'INSERT INTO registry.erasure_request (id, user_id, reauth_at) VALUES ($1, $2, now())',
        [randomUlid(), A],
      );
      await c.query('RESET ROLE');
    });
  });

  it('blocks cross-tenant registry_owner UPDATE on non-running or in-grace rows (#202)', async () => {
    await inTx(async (c) => {
      await seedUsers(c);
      const blocked = [
        await seedRequest(c, A, 'pending', 'agents_done', true),
        await seedRequest(c, B, 'running', 'agents_done', false),
        await seedRequest(c, A, 'cancelled', 'agents_done', true),
        await seedRequest(c, A, 'done', 'identity_done', true),
      ];
      for (const id of blocked) {
        const count = await ownerCrossTenantUpdate(
          c,
          "UPDATE registry.erasure_request SET stage = 'secrets_done' WHERE id = $1",
          [id],
        );
        expect(count).toBe(0);
      }
      expect(await stageOf(c, A, blocked[0]!)).toBe('agents_done');
      expect(await stageOf(c, B, blocked[1]!)).toBe('agents_done');
    });
  });

  it('blocks cross-tenant registry_owner UPDATE from leaving state running or extending grace (#202)', async () => {
    await inTx(async (c) => {
      await seedUsers(c);
      const req = await seedRequest(c, A, 'running', 'agents_done', true);
      await c.query("SELECT set_config('app.user_id', '', true)");
      await c.query('SET LOCAL ROLE registry_owner');
      await expectDenied(
        c,
        "UPDATE registry.erasure_request SET state = 'done' WHERE id = $1",
        [req],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        "UPDATE registry.erasure_request SET grace_until = now() + interval '30 days' WHERE id = $1",
        [req],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await c.query('RESET ROLE');
    });
  });
});

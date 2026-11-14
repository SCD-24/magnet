import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { A, asTenant, dbUrl, randomUlid } from './__fixtures__/db.js';
import { migrate, migrationsDir } from './migrate.js';

const MIGRATION_FILE = '0157_guidance_round2_seeds.sql';
/** Advisory-lock key of migrate.ts, so a re-apply here never interleaves with a migrator. */
const MIGRATION_LOCK_KEY = 7_421_001;
const BASE = { instructions: 'Review the diff.', model_class: 'coordinator' };
const skills = (...actions: string[]) => ({ tool_id: 'skills', version: 1, actions });
const WEB = { tool_id: 'web_fetch', version: 1, actions: ['fetch'] };

describe.skipIf(!dbUrl)('guidance round 2 migration 0157 (integration)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  async function inTx(fn: () => Promise<void>): Promise<void> {
    await c.query('BEGIN');
    try {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await asTenant(c, A);
      await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  }

  async function seed(specs: object[], active: number, status = 'active'): Promise<string> {
    const agent = randomUlid();
    await c.query(
      'INSERT INTO registry."user" (id, username) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [A, `sb-${A}`],
    );
    await c.query(
      'INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, $3, $4)',
      [agent, A, status, active],
    );
    for (const [i, spec] of specs.entries()) {
      await c.query(
        'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, $2, $3)',
        [agent, i + 1, JSON.stringify(spec)],
      );
    }
    return agent;
  }

  async function reapply(): Promise<void> {
    await c.query(readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8'));
    await asTenant(c, A);
  }

  async function versions(agent: string) {
    const res = await c.query(
      'SELECT version, spec, risky FROM registry.agent_definition WHERE agent_id = $1 ORDER BY version',
      [agent],
    );
    return res.rows;
  }

  it.each(['computer', 'skills'])('leaves the seeded %s row equal to the contract', async (id) => {
    const seedRow = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === id);
    const res = await c.query(
      'SELECT schema, risk_classes, description FROM tools.tool_version WHERE tool_id = $1 AND version = 1',
      [id],
    );
    expect(res.rows[0]).toEqual({
      schema: seedRow?.schema,
      risk_classes: seedRow?.riskClasses,
      description: seedRow?.description,
    });
  });

  it('appends propose as a new active version, keeping every other key', async () => {
    await inTx(async () => {
      const old = { ...BASE, tools: [WEB, skills('read')], extra: { k: [1] } };
      const agent = await seed([{ ...BASE, tools: [WEB] }, old], 2, 'archived');
      await reapply();
      const after = await versions(agent);
      expect(after).toHaveLength(3);
      expect(after[2]).toMatchObject({ version: 3, risky: true });
      expect(after[2]?.spec).toEqual({ ...old, tools: [WEB, skills('read', 'propose')] });
      const active = await c.query(
        'SELECT active_definition_version AS v FROM registry.agent WHERE id = $1',
        [agent],
      );
      expect(active.rows[0]?.v).toBe(3);
      const dep = await c.query(
        'SELECT version, previous_version, kind FROM registry.deployment WHERE agent_id = $1',
        [agent],
      );
      expect(dep.rows).toEqual([{ version: 3, previous_version: 2, kind: 'deploy' }]);
    });
  });

  it('leaves an agent without skills or already holding propose', async () => {
    await inTx(async () => {
      const none = await seed([{ ...BASE, tools: [WEB] }], 1);
      const has = await seed([{ ...BASE, tools: [skills('read', 'propose')] }], 1);
      await reapply();
      for (const agent of [none, has]) expect(await versions(agent)).toHaveLength(1);
    });
  });

  it('adds one version only, however often it runs', async () => {
    await inTx(async () => {
      const agent = await seed([{ ...BASE, tools: [skills('read')] }], 1);
      await reapply();
      await reapply();
      expect(await versions(agent)).toHaveLength(2);
    });
  });
});

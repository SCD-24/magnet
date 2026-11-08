import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { A, asTenant, dbUrl, randomUlid } from './__fixtures__/db.js';
import { migrate, migrationsDir } from './migrate.js';

const MIGRATION_FILE = '0132_computer_exec_root.sql';
/** Advisory-lock key of migrate.ts, so a re-apply here never interleaves with a migrator. */
const MIGRATION_LOCK_KEY = 7_421_001;
const BASE = { instructions: 'Install the driver.', model_class: 'coordinator' };
const computer = (...actions: string[]) => ({ tool_id: 'computer', version: 1, actions });
const WEB = { tool_id: 'web_fetch', version: 1, actions: ['fetch'] };

describe.skipIf(!dbUrl)('exec_root migrations 0132 and 0133 (integration)', () => {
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

  async function activeVersion(agent: string): Promise<unknown> {
    const res = await c.query(
      'SELECT active_definition_version AS v FROM registry.agent WHERE id = $1',
      [agent],
    );
    return res.rows[0]?.v;
  }

  it('leaves the seeded row equal to the contract', async () => {
    const seedRow = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'computer');
    const res = await c.query(
      "SELECT schema, risk_classes, description FROM tools.tool_version WHERE tool_id = 'computer' AND version = 1",
    );
    expect(res.rows[0]).toEqual({
      schema: seedRow?.schema,
      risk_classes: seedRow?.riskClasses,
      description: seedRow?.description,
    });
  });

  it('appends exec_root as a new active version of an archived agent, keeping every other key', async () => {
    await inTx(async () => {
      const old = { ...BASE, tools: [WEB, computer('exec', 'screenshot')], extra: { k: [1] } };
      const agent = await seed([{ ...BASE, tools: [WEB] }, old], 2, 'archived');
      await reapply();
      const after = await versions(agent);
      expect(after).toHaveLength(3);
      expect(after[2]).toMatchObject({ version: 3, risky: true });
      expect(after[2]?.spec).toEqual({
        ...old,
        tools: [WEB, computer('exec', 'screenshot', 'exec_root')],
      });
      expect(await activeVersion(agent)).toBe(3);
      const dep = await c.query(
        'SELECT version, previous_version, kind FROM registry.deployment WHERE agent_id = $1',
        [agent],
      );
      expect(dep.rows).toEqual([{ version: 3, previous_version: 2, kind: 'deploy' }]);
    });
  });

  it('leaves an agent without exec, without computer, or already holding exec_root', async () => {
    await inTx(async () => {
      const noExec = await seed([{ ...BASE, tools: [computer('screenshot')] }], 1);
      const none = await seed([{ ...BASE, tools: [WEB] }], 1);
      const has = await seed([{ ...BASE, tools: [computer('exec', 'exec_root')] }], 1);
      await reapply();
      for (const agent of [noExec, none, has]) expect(await versions(agent)).toHaveLength(1);
    });
  });

  it('adds one version only, however often it runs', async () => {
    await inTx(async () => {
      const agent = await seed([{ ...BASE, tools: [computer('exec')] }], 1);
      await reapply();
      await reapply();
      expect(await versions(agent)).toHaveLength(2);
    });
  });

  it('adds root_enabled to computer.agent_settings, off by default', async () => {
    const res = await c.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'computer' AND table_name = 'agent_settings'
          AND column_name = 'root_enabled'`,
    );
    expect(res.rows).toEqual([
      { data_type: 'boolean', is_nullable: 'NO', column_default: 'false' },
    ]);
  });
});

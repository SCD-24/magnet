import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { A, asTenant, dbUrl, randomUlid } from './__fixtures__/db.js';
import { migrate, migrationsDir } from './migrate.js';

const MIGRATION_FILE = '0091_files_view.sql';
/** Advisory-lock key of migrate.ts, so a re-apply here never interleaves with a migrator. */
const MIGRATION_LOCK_KEY = 7_421_001;
const BASE = { instructions: 'Send the weekly report.', model_class: 'coordinator' };
const files = (...actions: string[]) => ({ tool_id: 'files', version: 1, actions });
const WEB = { tool_id: 'web_fetch', version: 1, actions: ['fetch'] };

describe.skipIf(!dbUrl)('files view migration 0091 (integration)', () => {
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

  async function state(agent: string) {
    const q = (sql: string) => c.query(sql, [agent]).then((r) => r.rows);
    const [row] = await q(
      'SELECT active_definition_version AS v FROM registry.agent WHERE id = $1',
    );
    return {
      active: row.v as number,
      versions: await q(
        'SELECT version, spec, risky FROM registry.agent_definition WHERE agent_id = $1 ORDER BY version',
      ),
      deployments: await q(
        'SELECT version, kind, previous_version FROM registry.deployment WHERE agent_id = $1 ORDER BY version',
      ),
    };
  }

  it('leaves the seeded row equal to the contract', async () => {
    const seedRow = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'files');
    const res = await c.query(
      "SELECT schema, risk_classes, description FROM tools.tool_version WHERE tool_id = 'files' AND version = 1",
    );
    expect(res.rows[0]).toEqual({
      schema: seedRow?.schema,
      risk_classes: seedRow?.riskClasses,
      description: seedRow?.description,
    });
  });

  it('adds view as a new active version, keeping tool order and every other key', async () => {
    await inTx(async () => {
      const old = { ...BASE, tools: [WEB, files('read', 'list')], extra: { k: [1] } };
      const agent = await seed([old], 1);
      const before = await state(agent);
      await reapply();
      const after = await state(agent);
      expect(after.active).toBe(2);
      expect(after.versions[0]).toEqual(before.versions[0]);
      expect(after.versions[1]).toMatchObject({ version: 2, risky: true });
      expect(after.versions[1]?.spec).toEqual({
        ...old,
        tools: [WEB, files('read', 'list', 'view')],
      });
      expect(after.deployments).toEqual([{ version: 2, kind: 'deploy', previous_version: 1 }]);
    });
  });

  it('versions after the highest version and reaches an archived agent', async () => {
    await inTx(async () => {
      const specs = [1, 2, 3].map((n) => ({
        ...BASE,
        instructions: `v${n}`,
        tools: [files('read')],
      }));
      const agent = await seed(specs, 2, 'archived');
      await reapply();
      const after = await state(agent);
      expect(after.active).toBe(4);
      expect(after.versions[3]?.spec).toEqual({ ...specs[1], tools: [files('read', 'view')] });
    });
  });

  it('leaves an agent without files, or that has view, alone, and a second run changes nothing', async () => {
    await inTx(async () => {
      const without = await seed([{ ...BASE, tools: [WEB] }], 1);
      const missing = await seed([BASE], 1);
      const has = await seed([{ ...BASE, tools: [files('view')] }], 1);
      const backfilled = await seed([{ ...BASE, tools: [files('read')] }], 1);
      await reapply();
      for (const agent of [without, missing, has]) {
        expect((await state(agent)).versions).toHaveLength(1);
      }
      const first = await state(backfilled);
      await reapply();
      expect(await state(backfilled)).toEqual(first);
    });
  });
});

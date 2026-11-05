import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { A, asTenant, dbUrl, randomUlid } from './__fixtures__/db.js';
import { migrate, migrationsDir } from './migrate.js';

const MIGRATION_FILE = '0101_program_actions.sql';
/** Advisory-lock key of migrate.ts, so a re-apply here never interleaves with a migrator. */
const MIGRATION_LOCK_KEY = 7_421_001;
const BASE = { instructions: 'Serve the report.', model_class: 'coordinator' };
const PROGRAM_ACTIONS = ['start_program', 'list_programs', 'program_logs', 'stop_program'];
const START_RULE = { tool_ref: 'computer@*:start_program' };
const computer = (...actions: string[]) => ({ tool_id: 'computer', version: 1, actions });
const WEB = { tool_id: 'web_fetch', version: 1, actions: ['fetch'] };

describe.skipIf(!dbUrl)('program actions migration 0101 (integration)', () => {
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

  async function seed(specs: object[], active: number, granted = false): Promise<string> {
    const agent = randomUlid();
    await c.query(
      'INSERT INTO registry."user" (id, username) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [A, `sb-${A}`],
    );
    await c.query(
      'INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, $3, $4)',
      [agent, A, 'active', active],
    );
    for (const [i, spec] of specs.entries()) {
      await c.query(
        'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, $2, $3)',
        [agent, i + 1, JSON.stringify(spec)],
      );
    }
    if (granted) {
      await c.query(
        `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id) VALUES ($1, 'computer', 'allow', $2)`,
        [agent, A],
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

  async function rules(agent: string): Promise<unknown[]> {
    const res = await c.query(
      `SELECT conditions FROM policy.policy_rule
        WHERE scope_ref = $1 AND mode = 'ask' AND always_ask`,
      [agent],
    );
    return res.rows.map((r) => r.conditions as unknown);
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

  it('keeps the deletes of the migrations before it in purge_agent', async () => {
    const fn = await c.query<{ src: string }>(
      "SELECT prosrc AS src FROM pg_proc WHERE proname = 'purge_agent'",
    );
    for (const text of [
      'computer@*:start_program',
      'DELETE FROM policy.destination_allow',
      'DELETE FROM policy.run_grant',
      'DELETE FROM policy.agent_gate_override',
    ]) {
      expect(fn.rows[0]?.src).toContain(text);
    }
  });

  it('appends the four actions as a new active version, keeping tool order and every other key', async () => {
    await inTx(async () => {
      const old = { ...BASE, tools: [WEB, computer('exec', 'screenshot')], extra: { k: [1] } };
      const agent = await seed([old], 1);
      await reapply();
      const after = await versions(agent);
      expect(after).toHaveLength(2);
      expect(after[1]).toMatchObject({ version: 2, risky: true });
      expect(after[1]?.spec).toEqual({
        ...old,
        tools: [WEB, computer('exec', 'screenshot', ...PROGRAM_ACTIONS)],
      });
      const active = await c.query(
        'SELECT active_definition_version AS v FROM registry.agent WHERE id = $1',
        [agent],
      );
      expect(active.rows[0]?.v).toBe(2);
    });
  });

  it('leaves an agent without exec, without computer, or with start_program alone', async () => {
    await inTx(async () => {
      const noExec = await seed([{ ...BASE, tools: [computer('screenshot')] }], 1);
      const none = await seed([{ ...BASE, tools: [WEB] }], 1);
      const has = await seed([{ ...BASE, tools: [computer('exec', 'start_program')] }], 1);
      await reapply();
      for (const agent of [noExec, none, has]) expect(await versions(agent)).toHaveLength(1);
    });
  });

  it('gives every agent with a computer grant the default rule once, and a re-run adds nothing', async () => {
    await inTx(async () => {
      const granted = await seed([{ ...BASE, tools: [computer('exec')] }], 1, true);
      const ungranted = await seed([{ ...BASE, tools: [WEB] }], 1);
      await reapply();
      expect(await rules(granted)).toEqual([START_RULE]);
      expect(await rules(ungranted)).toEqual([]);
      await reapply();
      expect(await rules(granted)).toEqual([START_RULE]);
      expect(await versions(granted)).toHaveLength(2);
    });
  });
});

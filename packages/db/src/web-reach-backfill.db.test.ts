import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { A, B, asTenant, dbUrl, randomUlid, reapplyMigrationSql } from './__fixtures__/db.js';
import { planTx } from './__fixtures__/plan.js';
import { migrationsDir } from './migrate.js';

const MIGRATION = readFileSync(resolve(migrationsDir, '0222_web_reach_tools.sql'), 'utf8');
const MARKER = 'migration:0222_web_reach_tools';
const RESOLVE = { tool_id: 'resolve_link', version: 1, actions: ['resolve'] };
const LINKEDIN = { tool_id: 'linkedin_jobs', version: 1, actions: ['search', 'read'] };
const FILES = { tool_id: 'files', version: 1, actions: ['read', 'write'] };
const computer = (...actions: string[]) => ({ tool_id: 'computer', version: 1, actions });
const BASE = { instructions: 'Send the weekly report.', model_class: 'coordinator' };
const NOTICE = /^0222: web-reach tools added to (\d+) agents; (\d+) allow grants written$/;
const FORCED_SQL = `SELECT relname, relforcerowsecurity AS forced FROM pg_class WHERE oid IN
  ('registry.agent'::regclass, 'registry.agent_definition'::regclass,
   'registry.deployment'::regclass, 'policy."grant"'::regclass) ORDER BY relname`;

interface Seed {
  owner?: string;
  status?: string;
  /** Specs of versions 1..n. */
  specs: unknown[];
  active: number;
  /** Grants as [tool_id, mode]. */
  grants?: [string, string][];
}

interface State {
  versions: { version: number; spec: unknown; risky: boolean; created_by: string | null }[];
  active: number;
  status: string;
  deployments: Record<string, unknown>[];
  grants: { tool_id: string; mode: string; user_id: string }[];
}

/** Seeds one agent of `s.owner` (A by default) with its definitions and grants. */
async function seed(c: pg.Client, s: Seed): Promise<string> {
  const owner = s.owner ?? A;
  const agent = randomUlid();
  await asTenant(c, owner);
  await c.query(
    'INSERT INTO registry."user" (id, username) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [owner, `mb-${owner}`],
  );
  await c.query(
    'INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, $3, $4)',
    [agent, owner, s.status ?? 'active', s.active],
  );
  for (const [i, spec] of s.specs.entries()) {
    await c.query(
      'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, $2, $3)',
      [agent, i + 1, JSON.stringify(spec)],
    );
  }
  for (const [toolId, mode] of s.grants ?? []) {
    await c.query(
      'INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id) VALUES ($1, $2, $3, $4)',
      [agent, toolId, mode, owner],
    );
  }
  return agent;
}

/** Re-applies 0222 under the migration lock; returns its NOTICE. */
async function apply(c: pg.Client): Promise<string> {
  const notes: string[] = [];
  const on = (n: { message?: string }): void => {
    notes.push(n.message ?? '');
  };
  c.on('notice', on);
  try {
    await reapplyMigrationSql(c, MIGRATION);
  } finally {
    c.off('notice', on);
  }
  return notes.find((m) => NOTICE.test(m)) ?? '';
}

/** Definitions, active version, deployments and grants of `agent`, read as `owner`. */
async function state(c: pg.Client, agent: string, owner: string = A): Promise<State> {
  await asTenant(c, owner);
  const q = (sql: string) => c.query(sql, [agent]).then((r) => r.rows);
  const [row] = await q(
    'SELECT active_definition_version AS v, status FROM registry.agent WHERE id = $1',
  );
  return {
    versions: await q(
      'SELECT version, spec, risky, created_by FROM registry.agent_definition WHERE agent_id = $1 ORDER BY version',
    ),
    active: row.v,
    status: row.status,
    deployments: await q(
      `SELECT version, owner_id, kind, previous_version, eval_status, deployed_by
         FROM registry.deployment WHERE agent_id = $1 ORDER BY version`,
    ),
    grants: await q(
      'SELECT tool_id, mode, user_id FROM policy."grant" WHERE agent_id = $1 ORDER BY tool_id',
    ),
  };
}

/** The one deployment 0222 records for a move from `from` to `to` of an agent of `owner`. */
const deployment = (from: number, to: number, owner: string = A) => ({
  version: to,
  owner_id: owner,
  kind: 'deploy',
  previous_version: from,
  eval_status: 'acknowledged_unevaluated',
  deployed_by: MARKER,
});

/** The allow grants of the two new tools for `owner`, in tool_id order. */
const allows = (owner: string = A) =>
  ['linkedin_jobs', 'resolve_link'].map((tool_id) => ({ tool_id, mode: 'allow', user_id: owner }));

describe.skipIf(!dbUrl)('web-reach tools backfill migration 0222 (integration)', () => {
  it('adds both tools and read_page at max + 1 as the new active version, keeping everything else', () =>
    planTx(async (c) => {
      const specs = [1, 2, 3].map((n) => ({
        ...BASE,
        instructions: `v${n}`,
        tools: [FILES, computer('exec', 'screenshot')],
        setup: { id: 'developer', added: ['files'] },
        extra: { k: [1, 2] },
      }));
      const grants: [string, string][] = [
        ['computer', 'allow'],
        ['files', 'allow'],
      ];
      const agent = await seed(c, { specs, active: 2, grants });
      const before = await state(c, agent);
      const notice = await apply(c);
      const after = await state(c, agent);
      expect(after.active).toBe(4);
      expect(after.versions.slice(0, 3)).toEqual(before.versions);
      expect(after.versions[3]).toMatchObject({ version: 4, risky: true, created_by: MARKER });
      expect(after.versions[3]?.spec).toEqual({
        ...specs[1],
        tools: [FILES, computer('exec', 'screenshot', 'read_page'), RESOLVE, LINKEDIN],
      });
      expect(after.deployments).toEqual([deployment(2, 4)]);
      expect(after.grants).toEqual([...before.grants, ...allows()]);
      const [, agents, written] = NOTICE.exec(notice) ?? [];
      expect(Number(agents)).toBeGreaterThan(0);
      expect(Number(written)).toBeGreaterThan(0);
    }));

  it('adds only what is missing and leaves a computer entry without exec alone', () =>
    planTx(async (c) => {
      const noExec = await seed(c, {
        specs: [{ ...BASE, tools: [computer('screenshot'), RESOLVE] }],
        active: 1,
      });
      const full = await seed(c, {
        specs: [{ ...BASE, tools: [computer('exec', 'read_page'), RESOLVE, LINKEDIN] }],
        active: 1,
      });
      await apply(c);
      const a = await state(c, noExec);
      expect(a.versions[1]?.spec).toEqual({
        ...BASE,
        tools: [computer('screenshot'), RESOLVE, LINKEDIN],
      });
      expect(a.grants).toEqual(allows());
      const b = await state(c, full);
      expect(b.versions).toHaveLength(1);
      expect(b.active).toBe(1);
      expect(b.deployments).toEqual([]);
      expect(b.grants).toEqual(allows());
    }));

  it('keeps an existing deny grant', () =>
    planTx(async (c) => {
      const grants: [string, string][] = [['resolve_link', 'deny']];
      const agent = await seed(c, { specs: [{ ...BASE, tools: [FILES] }], active: 1, grants });
      await apply(c);
      const after = await state(c, agent);
      expect(after.grants).toEqual([
        allows()[0],
        { tool_id: 'resolve_link', mode: 'deny', user_id: A },
      ]);
    }));

  it('backfills an archived agent and a spec without a tools array', () =>
    planTx(async (c) => {
      const archived = await seed(c, {
        status: 'archived',
        specs: [{ ...BASE, tools: [FILES] }],
        active: 1,
      });
      const missing = await seed(c, { specs: [BASE], active: 1 });
      const odd = await seed(c, { specs: [{ ...BASE, tools: null }], active: 1 });
      await apply(c);
      const a = await state(c, archived);
      expect(a.status).toBe('archived');
      expect(a.versions[1]?.spec).toEqual({ ...BASE, tools: [FILES, RESOLVE, LINKEDIN] });
      for (const agent of [missing, odd]) {
        const after = await state(c, agent);
        expect(after.versions[1]?.spec).toEqual({ ...BASE, tools: [RESOLVE, LINKEDIN] });
        expect(after.grants).toEqual(allows());
      }
    }));

  it("backfills a second tenant's agents, each row with its own owner", () =>
    planTx(async (c) => {
      const ofA = await seed(c, { specs: [{ ...BASE, tools: [FILES] }], active: 1 });
      const ofB = await seed(c, { owner: B, specs: [{ ...BASE, tools: [FILES] }], active: 1 });
      await apply(c);
      for (const [agent, owner] of [
        [ofA, A],
        [ofB, B],
      ] as const) {
        const after = await state(c, agent, owner);
        expect(after.active).toBe(2);
        expect(after.deployments).toEqual([deployment(1, 2, owner)]);
        expect(after.grants).toEqual(allows(owner));
      }
    }));

  it('changes nothing on a second run and restores FORCE ROW LEVEL SECURITY', () =>
    planTx(async (c) => {
      const agent = await seed(c, {
        specs: [{ ...BASE, tools: [computer('exec')] }],
        active: 1,
      });
      await apply(c);
      const first = await state(c, agent);
      await apply(c);
      expect(await state(c, agent)).toEqual(first);
      const forced = (await c.query<{ forced: boolean }>(FORCED_SQL)).rows;
      expect(forced.map((r) => r.forced)).toEqual([true, true, true, true]);
    }));

  it('sets lock_timeout before its first table change and says to run it again', () =>
    planTx(async () => {
      const code = MIGRATION.split('\n').filter((l) => !l.startsWith('--') && l.trim() !== '');
      expect(code[0]).toBe("SET LOCAL lock_timeout = '5s';");
      expect(code.findIndex((l) => l.startsWith('ALTER TABLE'))).toBeGreaterThan(0);
      expect(code.some((l) => l.includes('LOCK TABLE'))).toBe(false);
      const header = MIGRATION.replace(/\n-- /g, ' ');
      expect(header).toContain(
        'On a lock timeout or a deadlock error nothing has changed; run the migration again.',
      );
    }));
});

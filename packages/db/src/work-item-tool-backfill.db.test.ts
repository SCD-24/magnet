import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { A, B, asTenant, dbUrl, randomUlid, reapplyMigrationSql } from './__fixtures__/db.js';
import { planTx, seedTask } from './__fixtures__/plan.js';
import { callWork, expectWorkRefused } from './__fixtures__/work-item-fn.js';
import { migrationsDir } from './migrate.js';

const MIGRATION = readFileSync(resolve(migrationsDir, '0284_work_item_tool_backfill.sql'), 'utf8');
const MARKER = 'migration:0284_work_item_tool_backfill';
const ACTIONS = ['create', 'show', 'list', 'fact', 'state', 'handoff', 'update'];
const WORK_ITEM = { tool_id: 'work_item', version: 1, actions: ACTIONS };
const READ_ONLY = { tool_id: 'work_item', version: 1, actions: ['show', 'list'] };
const PLAN = { tool_id: 'plan', version: 1, actions: ['create', 'update'] };
const FILES = { tool_id: 'files', version: 1, actions: ['read', 'write'] };
const BASE = { instructions: 'Send the weekly report.', model_class: 'coordinator' };
const SETUP = { id: 'developer', added: ['files'] };
const NOTICE = /^0284: work_item tool added to (\d+) agents; (\d+) allow grants written$/;
const FORCED_SQL = `SELECT relname, relforcerowsecurity AS forced FROM pg_class WHERE oid IN
  ('registry.agent'::regclass, 'registry.agent_definition'::regclass,
   'registry.deployment'::regclass, 'policy."grant"'::regclass,
   'runtime.user_tool_defaults'::regclass) ORDER BY relname`;

interface Seed {
  owner?: string;
  status?: string;
  /** Specs of versions 1..n. */
  specs: unknown[];
  active: number;
  /** Grants as [tool_id, mode]; the actions column stays NULL. */
  grants?: [string, string][];
  /** Grants as [tool_id, mode, actions]. */
  actionGrants?: [string, string, string[]][];
  /** Writes the owner's runtime.user_tool_defaults row for work_item. */
  includeInNewAgents?: boolean;
}

interface State {
  versions: { version: number; spec: unknown; risky: boolean; created_by: string | null }[];
  active: number;
  status: string;
  deployments: Record<string, unknown>[];
  grants: { tool_id: string; mode: string; user_id: string; actions: string[] | null }[];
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
  if (s.includeInNewAgents !== undefined) {
    await c.query(
      `INSERT INTO runtime.user_tool_defaults (user_id, tool_id, include_in_new_agents)
       VALUES ($1, 'work_item', $2)
       ON CONFLICT (user_id, tool_id) DO UPDATE
         SET include_in_new_agents = EXCLUDED.include_in_new_agents`,
      [owner, s.includeInNewAgents],
    );
  }
  for (const [toolId, mode] of s.grants ?? []) {
    await c.query(
      'INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id) VALUES ($1, $2, $3, $4)',
      [agent, toolId, mode, owner],
    );
  }
  for (const [toolId, mode, actions] of s.actionGrants ?? []) {
    await c.query(
      'INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id, actions) VALUES ($1, $2, $3, $4, $5)',
      [agent, toolId, mode, owner, actions],
    );
  }
  return agent;
}

/** Re-applies 0284 under the migration lock; returns its NOTICE. */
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
    active: row?.v,
    status: row?.status,
    deployments: await q(
      `SELECT version, owner_id, kind, previous_version, eval_status, deployed_by
         FROM registry.deployment WHERE agent_id = $1 ORDER BY version`,
    ),
    grants: await q(
      'SELECT tool_id, mode, user_id, actions FROM policy."grant" WHERE agent_id = $1 ORDER BY tool_id',
    ),
  };
}

/** The one deployment 0284 records for a move from `from` to `to` of an agent of `owner`. */
const deployment = (from: number, to: number, owner: string = A) => ({
  version: to,
  owner_id: owner,
  kind: 'deploy',
  previous_version: from,
  eval_status: 'acknowledged_unevaluated',
  deployed_by: MARKER,
});

/** The allow grant of work_item for `owner`, carrying its actions. */
const workItemAllow = (owner: string = A, actions: string[] = ACTIONS) => ({
  tool_id: 'work_item',
  mode: 'allow',
  user_id: owner,
  actions,
});

describe.skipIf(!dbUrl)('work_item tool backfill migration 0284 (integration)', () => {
  it('adds work_item at max + 1 as the new active version, keeping every other key and grant', () =>
    planTx(async (c) => {
      const specs = [1, 2, 3].map((n) => ({
        ...BASE,
        instructions: `v${n}`,
        tools: [FILES, PLAN],
        setup: SETUP,
        extra: { k: [1, 2] },
      }));
      const grants: [string, string][] = [
        ['files', 'allow'],
        ['plan', 'approve'],
      ];
      const agent = await seed(c, { specs, active: 2, grants });
      const before = await state(c, agent);
      const notice = await apply(c);
      const after = await state(c, agent);
      expect(after.active).toBe(4);
      expect(after.versions.slice(0, 3)).toEqual(before.versions);
      expect(after.versions[3]).toMatchObject({ version: 4, risky: true, created_by: MARKER });
      expect(after.versions[3]?.spec).toEqual({ ...specs[1], tools: [FILES, PLAN, WORK_ITEM] });
      expect(after.deployments).toEqual([deployment(2, 4)]);
      expect(after.grants).toEqual([...before.grants, workItemAllow()]);
      const [, agents, written] = NOTICE.exec(notice) ?? [];
      expect(Number(agents)).toBeGreaterThan(0);
      expect(Number(written)).toBeGreaterThan(0);
    }));

  it('writes the grant with all seven actions in its actions column, never NULL', () =>
    planTx(async (c) => {
      const agent = await seed(c, { specs: [{ ...BASE, tools: [FILES] }], active: 1 });
      await apply(c);
      const { grants } = await state(c, agent);
      expect(grants).toEqual([workItemAllow()]);
      expect(grants[0]?.actions).not.toBeNull();
    }));

  it('leaves an agent that already lists work_item as it is, actions not widened', () =>
    planTx(async (c) => {
      const trial = await seed(c, { specs: [{ ...BASE, tools: [WORK_ITEM] }], active: 1 });
      const subset = await seed(c, { specs: [{ ...BASE, tools: [FILES, READ_ONLY] }], active: 1 });
      const [trialBefore, subsetBefore] = [await state(c, trial), await state(c, subset)];
      await apply(c);
      const [trialAfter, subsetAfter] = [await state(c, trial), await state(c, subset)];
      expect(trialAfter.versions).toEqual(trialBefore.versions);
      expect(trialAfter.active).toBe(1);
      expect(trialAfter.deployments).toEqual([]);
      expect(trialAfter.grants).toEqual([workItemAllow()]);
      expect(subsetAfter.versions).toEqual(subsetBefore.versions);
      expect(subsetAfter.active).toBe(1);
      expect(subsetAfter.deployments).toEqual([]);
      expect(subsetAfter.grants).toEqual([workItemAllow(A, ['show', 'list'])]);
    }));

  it('keeps an existing work_item grant of any mode and its actions', () =>
    planTx(async (c) => {
      const deny = await seed(c, {
        specs: [{ ...BASE, tools: [FILES] }],
        active: 1,
        actionGrants: [['work_item', 'deny', ['show']]],
      });
      const trial = await seed(c, {
        specs: [{ ...BASE, tools: [WORK_ITEM] }],
        active: 1,
        actionGrants: [['work_item', 'allow', ['create', 'show', 'list', 'fact']]],
      });
      await apply(c);
      const denied = await state(c, deny);
      expect(denied.active).toBe(2);
      expect(denied.grants).toEqual([
        { tool_id: 'work_item', mode: 'deny', user_id: A, actions: ['show'] },
      ]);
      expect((await state(c, trial)).grants).toEqual([
        workItemAllow(A, ['create', 'show', 'list', 'fact']),
      ]);
    }));

  it('adds work_item to an archived agent too, so a restored agent has the tool', () =>
    planTx(async (c) => {
      const old = { ...BASE, tools: [FILES] };
      const agent = await seed(c, { status: 'archived', specs: [old], active: 1 });
      await apply(c);
      const after = await state(c, agent);
      expect(after.status).toBe('archived');
      expect(after.versions[1]?.spec).toEqual({ ...old, tools: [FILES, WORK_ITEM] });
      expect(after.grants).toEqual([workItemAllow()]);
    }));

  it('gives a spec without a tools array one that holds only work_item', () =>
    planTx(async (c) => {
      const missing = await seed(c, { specs: [BASE], active: 1 });
      const odd = await seed(c, { specs: [{ ...BASE, tools: null }], active: 1 });
      await apply(c);
      for (const agent of [missing, odd]) {
        const after = await state(c, agent);
        expect(after.versions[1]?.spec).toEqual({ ...BASE, tools: [WORK_ITEM] });
        expect(after.grants).toEqual([workItemAllow()]);
      }
    }));

  it('skips an agent whose spec is not an object', () =>
    planTx(async (c) => {
      const agent = await seed(c, { specs: [[1, 2]], active: 1 });
      await apply(c);
      const after = await state(c, agent);
      expect(after.active).toBe(1);
      expect(after.versions).toHaveLength(1);
      expect(after.grants).toEqual([]);
    }));

  it('skips an owner who switched work_item off for new agents, and only that owner', () =>
    planTx(async (c) => {
      const optedOut = await seed(c, {
        specs: [{ ...BASE, tools: [FILES] }],
        active: 1,
        includeInNewAgents: false,
      });
      const other = await seed(c, { owner: B, specs: [{ ...BASE, tools: [FILES] }], active: 1 });
      const before = await state(c, optedOut);
      await apply(c);
      expect(await state(c, optedOut)).toEqual(before);
      expect((await state(c, optedOut)).grants).toEqual([]);
      expect((await state(c, other, B)).active).toBe(2);
    }));

  it('backfills an owner whose row says work_item is included for new agents', () =>
    planTx(async (c) => {
      const agent = await seed(c, {
        specs: [{ ...BASE, tools: [FILES] }],
        active: 1,
        includeInNewAgents: true,
      });
      await apply(c);
      expect((await state(c, agent)).active).toBe(2);
    }));

  it('keeps plan where it was and adds it nowhere', () =>
    planTx(async (c) => {
      const holder = await seed(c, { specs: [{ ...BASE, tools: [PLAN] }], active: 1 });
      const other = await seed(c, { specs: [{ ...BASE, tools: [FILES] }], active: 1 });
      await apply(c);
      expect((await state(c, holder)).versions[1]?.spec).toEqual({
        ...BASE,
        tools: [PLAN, WORK_ITEM],
      });
      const after = await state(c, other);
      expect(after.versions[1]?.spec).toEqual({ ...BASE, tools: [FILES, WORK_ITEM] });
      expect(after.grants).toEqual([workItemAllow()]);
    }));

  it('changes nothing on a second run', () =>
    planTx(async (c) => {
      const without = await seed(c, { specs: [{ ...BASE, tools: [FILES] }], active: 1 });
      const listed = await seed(c, { specs: [{ ...BASE, tools: [WORK_ITEM] }], active: 1 });
      const optedOut = await seed(c, {
        owner: B,
        specs: [{ ...BASE, tools: [FILES] }],
        active: 1,
        includeInNewAgents: false,
      });
      await apply(c);
      const states = async () => [
        await state(c, without),
        await state(c, listed),
        await state(c, optedOut, B),
      ];
      const first = await states();
      await apply(c);
      expect(await states()).toEqual(first);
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
        expect(after.grants).toEqual([workItemAllow(owner)]);
      }
    }));

  it("keeps a backfilled agent from handing to, or waiting on, another tenant's agent", () =>
    planTx(async (c) => {
      const ofA = await seed(c, { specs: [{ ...BASE, tools: [FILES] }], active: 1 });
      const ofB = await seed(c, { owner: B, specs: [{ ...BASE, tools: [FILES] }], active: 1 });
      await apply(c);
      const task = await seedTask(c, A, ofA);
      const { item } = await callWork(c, 'create', task, { title: 'Backfilled' }, { user: A });
      const calls = [
        { fn: 'handoff' as const, taskId: task, args: { item: item.id, agent: ofB } },
        {
          fn: 'state' as const,
          taskId: task,
          args: { item: item.id, to: 'waiting', waiting_on: ofB },
        },
      ];
      for (const call of calls) {
        await expectWorkRefused(c, call, 'work_item_agent_unknown', { user: A });
      }
    }));

  it('restores FORCE ROW LEVEL SECURITY on the five tables it lifted it on', () =>
    planTx(async (c) => {
      await apply(c);
      const forced = (await c.query<{ forced: boolean }>(FORCED_SQL)).rows;
      expect(forced).toHaveLength(5);
      expect(forced.every((r) => r.forced)).toBe(true);
    }));

  it('picks up an agent created without work_item after the first run, and only that one', () =>
    planTx(async (c) => {
      const early = await seed(c, { specs: [{ ...BASE, tools: [FILES] }], active: 1 });
      await apply(c);
      const done = await state(c, early);
      const late = await seed(c, { specs: [{ ...BASE, tools: [FILES] }], active: 1 });
      await apply(c);
      expect(await state(c, early)).toEqual(done);
      const after = await state(c, late);
      expect(after.active).toBe(2);
      expect(after.versions[1]?.spec).toEqual({ ...BASE, tools: [FILES, WORK_ITEM] });
      expect(after.deployments).toEqual([deployment(1, 2)]);
      expect(after.grants).toEqual([workItemAllow()]);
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

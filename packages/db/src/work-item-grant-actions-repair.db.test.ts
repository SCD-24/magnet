import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { A, B, asTenant, dbUrl, randomUlid, reapplyMigrationSql } from './__fixtures__/db.js';
import { planTx } from './__fixtures__/plan.js';
import { migrationsDir } from './migrate.js';

const BACKFILL = readFileSync(resolve(migrationsDir, '0284_work_item_tool_backfill.sql'), 'utf8');
const REPAIR = readFileSync(
  resolve(migrationsDir, '0288_work_item_grant_actions_repair.sql'),
  'utf8',
);
const NOTICE = /^0288: work_item grant actions narrowed to the spec on (\d+) grants$/;
const SEVEN = ['create', 'show', 'list', 'fact', 'state', 'handoff', 'update'];
const BASE = { instructions: 'Send the weekly report.', model_class: 'coordinator' };
const NO_ACTIONS = { tool_id: 'work_item', version: 1 };
const FILES = { tool_id: 'files', version: 1, actions: ['read', 'write'] };
const FORCED_SQL = `SELECT relname, relforcerowsecurity AS forced FROM pg_class WHERE oid IN
  ('registry.agent'::regclass, 'registry.agent_definition'::regclass,
   'policy."grant"'::regclass) ORDER BY relname`;

/** Seeds one agent of `owner` with one definition and grants as [tool_id, mode, actions]. */
async function seed(
  c: pg.Client,
  spec: unknown,
  grants: [string, string, string[] | null][] = [],
  owner: string = A,
): Promise<string> {
  const agent = randomUlid();
  await asTenant(c, owner);
  await c.query(
    'INSERT INTO registry."user" (id, username) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [owner, `ga-${owner}`],
  );
  await c.query(
    'INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, $3, 1)',
    [agent, owner, 'active'],
  );
  await c.query(
    'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 1, $2)',
    [agent, JSON.stringify(spec)],
  );
  for (const [toolId, mode, actions] of grants) {
    await c.query(
      'INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id, actions) VALUES ($1, $2, $3, $4, $5)',
      [agent, toolId, mode, owner, actions],
    );
  }
  return agent;
}

type Grant = { tool_id: string; mode: string; actions: string[] | null };

async function grants(c: pg.Client, agent: string, owner: string = A): Promise<Grant[]> {
  await asTenant(c, owner);
  const res = await c.query<Grant>(
    'SELECT tool_id, mode, actions FROM policy."grant" WHERE agent_id = $1 ORDER BY tool_id',
    [agent],
  );
  return res.rows;
}

async function apply(c: pg.Client, sql: string): Promise<string> {
  const notes: string[] = [];
  const on = (n: { message?: string }): void => {
    notes.push(n.message ?? '');
  };
  c.on('notice', on);
  try {
    await reapplyMigrationSql(c, sql);
  } finally {
    c.off('notice', on);
  }
  return notes.find((m) => NOTICE.test(m)) ?? '';
}

const wi = (mode: string, actions: string[] | null): Grant => ({
  tool_id: 'work_item',
  mode,
  actions,
});

describe.skipIf(!dbUrl)('work_item grant actions repair migration 0288 (integration)', () => {
  it('narrows the grant 0284 wrote for an entry without actions to none, as the registry reads it', () =>
    planTx(async (c) => {
      const agent = await seed(c, { ...BASE, tools: [FILES, NO_ACTIONS] });
      await apply(c, BACKFILL);
      // The defect: 0284 gave the entry without actions the seven actions.
      expect(await grants(c, agent)).toEqual([wi('allow', SEVEN)]);
      await apply(c, REPAIR);
      expect(await grants(c, agent)).toEqual([wi('allow', [])]);
    }));

  it('keeps the mode and every other grant of the agent', () =>
    planTx(async (c) => {
      const agent = await seed(c, { ...BASE, tools: [FILES, NO_ACTIONS] }, [
        ['work_item', 'approve', SEVEN],
        ['files', 'allow', ['read']],
      ]);
      await apply(c, REPAIR);
      expect(await grants(c, agent)).toEqual([
        { tool_id: 'files', mode: 'allow', actions: ['read'] },
        wi('approve', []),
      ]);
    }));

  it('takes the union of the entries that do carry actions when the spec lists work_item twice', () =>
    planTx(async (c) => {
      const spec = {
        ...BASE,
        tools: [
          NO_ACTIONS,
          { tool_id: 'work_item', version: 1, actions: ['show', 'list', 'show', 7] },
        ],
      };
      const agent = await seed(c, spec, [['work_item', 'allow', SEVEN]]);
      await apply(c, REPAIR);
      expect(await grants(c, agent)).toEqual([wi('allow', ['show', 'list'])]);
    }));

  it('leaves a grant that already equals its entry, and one the user narrowed', () =>
    planTx(async (c) => {
      const subset = { tool_id: 'work_item', version: 1, actions: ['show', 'list'] };
      const all = { tool_id: 'work_item', version: 1, actions: SEVEN };
      const same = await seed(c, { ...BASE, tools: [subset] }, [
        ['work_item', 'allow', ['show', 'list']],
      ]);
      const full = await seed(c, { ...BASE, tools: [all] }, [['work_item', 'allow', SEVEN]]);
      const narrowed = await seed(c, { ...BASE, tools: [NO_ACTIONS] }, [
        ['work_item', 'allow', ['show']],
      ]);
      const empty = await seed(c, { ...BASE, tools: [NO_ACTIONS] }, [['work_item', 'allow', []]]);
      const legacy = await seed(c, { ...BASE, tools: [NO_ACTIONS] }, [
        ['work_item', 'allow', null],
      ]);
      const agents = [same, full, narrowed, empty, legacy];
      const read = async (): Promise<Grant[][]> => {
        const out: Grant[][] = [];
        for (const a of agents) out.push(await grants(c, a));
        return out;
      };
      const before = await read();
      const notice = await apply(c, REPAIR);
      expect(NOTICE.exec(notice)?.[1]).toBeDefined();
      expect(await read()).toEqual(before);
    }));

  it('leaves the grant of an agent whose spec does not list work_item', () =>
    planTx(async (c) => {
      const agent = await seed(c, { ...BASE, tools: [FILES] }, [['work_item', 'allow', SEVEN]]);
      await apply(c, REPAIR);
      expect(await grants(c, agent)).toEqual([wi('allow', SEVEN)]);
    }));

  it("repairs each tenant's grants and changes nothing on a second run", () =>
    planTx(async (c) => {
      const ofA = await seed(c, { ...BASE, tools: [NO_ACTIONS] }, [['work_item', 'allow', SEVEN]]);
      const ofB = await seed(
        c,
        { ...BASE, tools: [NO_ACTIONS] },
        [['work_item', 'allow', SEVEN]],
        B,
      );
      const first = await apply(c, REPAIR);
      expect(Number(NOTICE.exec(first)?.[1])).toBeGreaterThanOrEqual(2);
      expect(await grants(c, ofA)).toEqual([wi('allow', [])]);
      expect(await grants(c, ofB, B)).toEqual([wi('allow', [])]);
      expect(NOTICE.exec(await apply(c, REPAIR))?.[1]).toBe('0');
      expect(await grants(c, ofA)).toEqual([wi('allow', [])]);
    }));

  it('restores FORCE ROW LEVEL SECURITY on the three tables it lifted it on', () =>
    planTx(async (c) => {
      await apply(c, REPAIR);
      const forced = (await c.query<{ forced: boolean }>(FORCED_SQL)).rows;
      expect(forced).toHaveLength(3);
      expect(forced.every((r) => r.forced)).toBe(true);
    }));
});

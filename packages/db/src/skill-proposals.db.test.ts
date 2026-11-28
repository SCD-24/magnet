import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  B,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  PG_INSUFFICIENT_PRIVILEGE,
} from './__fixtures__/db.js';
import { migrate } from './migrate.js';
import { countProposals } from './skill-proposals.js';

const AGENT = fixture('AG1');
const OTHER_AGENT = fixture('AG2');
const TASK = fixture('TS1');
const MAX_INSTRUCTIONS = 16000;
const PENDING_CAP = 3;

/** The 9-argument call of 0127; the uncounted keys default to none. */
const FILE_SQL = `SELECT runtime.file_skill_proposal($1, $2, $3, $4, $5, $6, $7, $8, $9) AS id`;
const FILE_UNCOUNTED_SQL = `SELECT runtime.file_skill_proposal($1, $2, $3, $4, $5, $6, $7, $8, $9,
  $10::text[]) AS id`;
const HIDDEN = ['hidden-a', 'hidden-b', 'hidden-c'];

describe.skipIf(!dbUrl)('skill proposals migration 0127 (integration)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  /** Runs `fn` as `role` for `user` in a transaction that is always rolled back. */
  async function asRole(role: string, user: string, fn: () => Promise<void>): Promise<void> {
    await c.query('BEGIN');
    try {
      await asTenant(c, user);
      await c.query(`SET LOCAL ROLE ${role}`);
      await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  }

  /** Files one proposal through the function and returns its id. */
  async function file(
    agent = AGENT,
    opts: { key?: string; instructions?: string; uncounted?: string[] } = {},
  ): Promise<string> {
    const sql = opts.uncounted === undefined ? FILE_SQL : FILE_UNCOUNTED_SQL;
    const res = await c.query<{ id: string }>(sql, [
      agent,
      TASK,
      opts.key ?? 'triage-inbox',
      'new',
      'Triage inbox',
      'Sort new mail by urgency.',
      opts.instructions ?? 'Read each new message and label it.',
      null,
      false,
      ...(opts.uncounted === undefined ? [] : [opts.uncounted]),
    ]);
    return res.rows[0]!.id;
  }

  /** Expects `fn` to fail with the raised message, then restores the transaction. */
  async function expectRaised(fn: () => Promise<unknown>, message: string): Promise<void> {
    await c.query('SAVEPOINT raised');
    await expect(fn()).rejects.toMatchObject({ message });
    await c.query('ROLLBACK TO raised');
  }

  it('lets the worker file a pending proposal only through the function', async () => {
    await asRole('agent_worker_skills', A, async () => {
      await expectDenied(
        c,
        `INSERT INTO runtime.skill_proposal
           (id, user_id, agent_id, task_id, key, kind, name, description, instructions, from_outside_content)
         VALUES ($1, $2, $3, $4, 'k', 'new', 'n', 'd', 'i', false)`,
        [fixture('PX1'), A, AGENT, TASK],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      const id = await file();
      expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      const row = await c.query('SELECT * FROM runtime.skill_proposal WHERE id = $1', [id]);
      expect(row.rows[0]).toMatchObject({
        user_id: A,
        agent_id: AGENT,
        task_id: TASK,
        key: 'triage-inbox',
        kind: 'new',
        base_hash: null,
        from_outside_content: false,
        status: 'pending',
        decided_at: null,
      });
    });
  });

  it('counts the proposals of a status as a number, without excluded keys, for the user only', async () => {
    await asRole('agent_worker_skills', A, async () => {
      await file();
      await file(AGENT, { key: 'second' });
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE platform_api_skills');
      const client = c as unknown as pg.PoolClient;
      expect(await countProposals(client, 'pending')).toBe(2);
      expect(await countProposals(client, 'accepted')).toBe(0);
      expect(await countProposals(client, 'pending', ['second', 'absent'])).toBe(1);
      expect(await countProposals(client, 'pending', ['second', 'triage-inbox'])).toBe(0);
      await asTenant(c, B);
      expect(await countProposals(client, 'pending')).toBe(0);
    });
  });

  it('grants the function to the worker only', async () => {
    await asRole('platform_api_skills', A, async () => {
      await expectDenied(
        c,
        FILE_SQL,
        [AGENT, TASK, 'k', 'new', 'n', 'd', 'i', null, false],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it("hides one user's proposals from another", async () => {
    await asRole('agent_worker_skills', A, async () => {
      const id = await file();
      await asTenant(c, B);
      const seen = await c.query('SELECT id FROM runtime.skill_proposal WHERE id = $1', [id]);
      expect(seen.rows).toEqual([]);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE platform_api_skills');
      const upd = await c.query(
        "UPDATE runtime.skill_proposal SET status = 'accepted', decided_at = now() WHERE id = $1",
        [id],
      );
      expect(upd.rowCount).toBe(0);
    });
  });

  it('refuses a fourth pending proposal per agent until one is rejected', async () => {
    await asRole('agent_worker_skills', A, async () => {
      const ids: string[] = [];
      for (let i = 0; i < PENDING_CAP; i += 1) ids.push(await file(AGENT, { key: `skill-${i}` }));
      await expectRaised(() => file(AGENT, { key: 'skill-x' }), 'proposal_cap');
      expect(await file(OTHER_AGENT)).toMatch(/^[0-9A-Z]{26}$/);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE platform_api_skills');
      await c.query(
        "UPDATE runtime.skill_proposal SET status = 'rejected', decided_at = now() WHERE id = $1",
        [ids[0]],
      );
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE agent_worker_skills');
      expect(await file(AGENT, { key: 'skill-x' })).toMatch(/^[0-9A-Z]{26}$/);
    });
  });

  it('leaves pending proposals of uncounted keys out of the cap of a counted key', async () => {
    await asRole('agent_worker_skills', A, async () => {
      for (const key of HIDDEN) await file(AGENT, { key, uncounted: HIDDEN });
      for (let i = 0; i < PENDING_CAP; i += 1) {
        await file(AGENT, { key: `skill-${i}`, uncounted: HIDDEN });
      }
      await expectRaised(() => file(AGENT, { key: 'skill-x', uncounted: HIDDEN }), 'proposal_cap');
      await expectRaised(() => file(AGENT, { key: 'skill-x' }), 'proposal_cap');
      const pending = await c.query(
        "SELECT key FROM runtime.skill_proposal WHERE agent_id = $1 AND status = 'pending'",
        [AGENT],
      );
      expect(pending.rows.map((r) => r.key).sort()).toEqual([
        ...HIDDEN,
        'skill-0',
        'skill-1',
        'skill-2',
      ]);
    });
  });

  it('counts every pending proposal when an uncounted key is filed', async () => {
    await asRole('agent_worker_skills', A, async () => {
      for (let i = 0; i < PENDING_CAP; i += 1) {
        await file(AGENT, { key: `skill-${i}`, uncounted: HIDDEN });
      }
      await expectRaised(() => file(AGENT, { key: 'hidden-a', uncounted: HIDDEN }), 'proposal_cap');
    });
  });

  it('keeps one file_skill_proposal, so the 9-argument call resolves to it', async () => {
    const res = await c.query<{ args: string }>(
      `SELECT pg_get_function_identity_arguments(p.oid) AS args FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'runtime' AND p.proname = 'file_skill_proposal'`,
    );
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]!.args).toContain('p_uncounted_keys text[]');
  });

  it('refuses instructions over 16000 characters', async () => {
    await asRole('agent_worker_skills', A, async () => {
      await expectRaised(
        () => file(AGENT, { instructions: 'x'.repeat(MAX_INSTRUCTIONS + 1) }),
        'proposal_too_large',
      );
      expect(await file(AGENT, { instructions: 'x'.repeat(MAX_INSTRUCTIONS) })).toMatch(
        /^[0-9A-Z]{26}$/,
      );
    });
  });

  it('lets platform API update only status and decided_at', async () => {
    await asRole('agent_worker_skills', A, async () => {
      const id = await file();
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE platform_api_skills');
      await expectDenied(
        c,
        "UPDATE runtime.skill_proposal SET instructions = 'other' WHERE id = $1",
        [id],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('adds user_skills.scope_agent_id, null (all agents) by default', async () => {
    await asRole('platform_api_skills', A, async () => {
      const row = await c.query<{ scope_agent_id: string | null }>(
        `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions)
         VALUES ($1, 'my-skill', false, 'My skill', 'd', 'i') RETURNING scope_agent_id`,
        [A],
      );
      expect(row.rows[0]!.scope_agent_id).toBeNull();
      const scoped = await c.query<{ scope_agent_id: string | null }>(
        `UPDATE runtime.user_skills SET scope_agent_id = $2 WHERE user_id = $1 AND key = 'my-skill'
         RETURNING scope_agent_id`,
        [A, AGENT],
      );
      expect(scoped.rows[0]!.scope_agent_id).toBe(AGENT);
    });
  });

  it('seeds the skills propose action as write-reversible', async () => {
    const res = await c.query<{
      schema: { actions: Record<string, unknown> };
      risk_classes: unknown;
    }>(
      "SELECT schema, risk_classes FROM tools.tool_version WHERE tool_id = 'skills' AND version = 1",
    );
    expect(Object.keys(res.rows[0]!.schema.actions).sort()).toEqual(['propose', 'read']);
    expect(res.rows[0]!.risk_classes).toEqual({ read: 'read', propose: 'write-reversible' });
  });
});

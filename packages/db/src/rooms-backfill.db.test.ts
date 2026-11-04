import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { A, B, asTenant, dbUrl, randomUlid } from './__fixtures__/db.js';
import { migrate, migrationsDir } from './migrate.js';

const MIGRATION_FILE = '0089_rooms_backfill.sql';
/** Advisory-lock key of migrate.ts, so a re-apply here never interleaves with a migrator. */
const MIGRATION_LOCK_KEY = 7_421_001;
const ROOMS = { tool_id: 'rooms', version: 1, actions: ['list', 'read', 'post'] };
const SECRETS = { tool_id: 'secrets', version: 1, actions: ['request', 'list'] };
const FILES = { tool_id: 'files', version: 1, actions: ['read', 'write'] };
const BASE = { instructions: 'Send the weekly report.', model_class: 'coordinator' };

interface Seed {
  status?: string;
  /** Specs of versions 1..n. */
  specs: object[];
  active: number;
  grantMode?: string;
}

interface State {
  versions: { version: number; spec: unknown; risky: boolean; created_by: string | null }[];
  active: number;
  deployments: { version: number; kind: string; previous_version: number | null }[];
  grants: { tool_id: string; mode: string }[];
}

describe.skipIf(!dbUrl)('rooms backfill migration 0089 (integration)', () => {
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
      // Lock first, as a migrator does, so this transaction's row locks never wait on one.
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await asTenant(c, A);
      await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  }

  async function seed(s: Seed): Promise<string> {
    const agent = randomUlid();
    await c.query(
      'INSERT INTO registry."user" (id, username) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [A, `sb-${A}`],
    );
    await c.query(
      'INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, $3, $4)',
      [agent, A, s.status ?? 'active', s.active],
    );
    for (const [i, spec] of s.specs.entries()) {
      await c.query(
        'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, $2, $3)',
        [agent, i + 1, JSON.stringify(spec)],
      );
    }
    if (s.grantMode !== undefined) {
      await c.query(
        'INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id) VALUES ($1, $2, $3, $4)',
        [agent, 'rooms', s.grantMode, A],
      );
    }
    return agent;
  }

  async function reapply(): Promise<void> {
    await c.query(readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8'));
    await asTenant(c, A);
  }

  async function state(agent: string): Promise<State> {
    const q = (sql: string) => c.query(sql, [agent]).then((r) => r.rows);
    const [agentRow] = await q(
      'SELECT active_definition_version AS v FROM registry.agent WHERE id = $1',
    );
    return {
      versions: await q(
        'SELECT version, spec, risky, created_by FROM registry.agent_definition WHERE agent_id = $1 ORDER BY version',
      ),
      active: agentRow.v,
      deployments: await q(
        'SELECT version, kind, previous_version FROM registry.deployment WHERE agent_id = $1 ORDER BY version',
      ),
      grants: await q(
        'SELECT tool_id, mode FROM policy."grant" WHERE agent_id = $1 ORDER BY tool_id',
      ),
    };
  }

  it('adds rooms as a new active version and an allow grant, keeping the rest', async () => {
    await inTx(async () => {
      const old = { ...BASE, tools: [FILES], extra: { k: [1, 2] } };
      const agent = await seed({ specs: [old], active: 1 });
      const before = await state(agent);
      await reapply();
      const after = await state(agent);
      expect(after.active).toBe(2);
      expect(after.versions[0]).toEqual(before.versions[0]);
      expect(after.versions[1]).toMatchObject({ version: 2, risky: true });
      expect(after.versions[1]?.spec).toEqual({ ...old, tools: [FILES, ROOMS] });
      expect(after.deployments).toEqual([{ version: 2, kind: 'deploy', previous_version: 1 }]);
      expect(after.grants).toEqual([{ tool_id: 'rooms', mode: 'allow' }]);
    });
  });

  it('adds a grant, not a version, when the active definition already has rooms', async () => {
    await inTx(async () => {
      const agent = await seed({ specs: [{ ...BASE, tools: [ROOMS] }], active: 1 });
      await reapply();
      const after = await state(agent);
      expect(after.versions).toHaveLength(1);
      expect(after.active).toBe(1);
      expect(after.deployments).toEqual([]);
      expect(after.grants).toEqual([{ tool_id: 'rooms', mode: 'allow' }]);
    });
  });

  it('keeps an existing approve grant', async () => {
    await inTx(async () => {
      const agent = await seed({
        specs: [{ ...BASE, tools: [] }],
        active: 1,
        grantMode: 'approve',
      });
      await reapply();
      const after = await state(agent);
      expect(after.active).toBe(2);
      expect(after.grants).toEqual([{ tool_id: 'rooms', mode: 'approve' }]);
    });
  });

  it('versions after the highest version when a rollback left a higher one', async () => {
    await inTx(async () => {
      const specs = [1, 2, 3].map((n) => ({ ...BASE, instructions: `v${n}`, tools: [FILES] }));
      const agent = await seed({ specs, active: 2 });
      await reapply();
      const after = await state(agent);
      expect(after.active).toBe(4);
      expect(after.versions.map((v) => v.version)).toEqual([1, 2, 3, 4]);
      expect(after.versions[3]?.spec).toEqual({ ...specs[1], tools: [FILES, ROOMS] });
      expect(after.deployments).toEqual([{ version: 4, kind: 'deploy', previous_version: 2 }]);
    });
  });

  it('adds rooms to an archived agent too, so a restored agent has the tool', async () => {
    await inTx(async () => {
      const old = { ...BASE, tools: [FILES] };
      const agent = await seed({ status: 'archived', specs: [old], active: 1 });
      await reapply();
      const after = await state(agent);
      expect(after.active).toBe(2);
      expect(after.versions[1]?.spec).toEqual({ ...old, tools: [FILES, ROOMS] });
      expect(after.grants).toEqual([{ tool_id: 'rooms', mode: 'allow' }]);
      const status = await c.query('SELECT status FROM registry.agent WHERE id = $1', [agent]);
      expect(status.rows[0]?.status).toBe('archived');
    });
  });

  it('treats a missing or non-array spec.tools as empty and keeps the other keys', async () => {
    await inTx(async () => {
      const missing = await seed({ specs: [BASE], active: 1 });
      const odd = await seed({ specs: [{ ...BASE, tools: null }], active: 1 });
      await reapply();
      for (const agent of [missing, odd]) {
        const after = await state(agent);
        expect(after.versions[1]?.spec).toEqual({ ...BASE, tools: [ROOMS] });
        expect(after.grants).toEqual([{ tool_id: 'rooms', mode: 'allow' }]);
      }
    });
  });

  it('changes nothing on a second run and writes no other grants', async () => {
    await inTx(async () => {
      const agent = await seed({ specs: [{ ...BASE, tools: [FILES] }], active: 1 });
      await reapply();
      const first = await state(agent);
      await reapply();
      expect(await state(agent)).toEqual(first);
      expect(first.grants.map((g) => g.tool_id)).toEqual(['rooms']);
    });
  });

  it('appends rooms after the tools an agent already has, secrets included', async () => {
    await inTx(async () => {
      const agent = await seed({ specs: [{ ...BASE, tools: [FILES, SECRETS] }], active: 1 });
      await reapply();
      const after = await state(agent);
      expect(after.versions[1]?.spec).toEqual({ ...BASE, tools: [FILES, SECRETS, ROOMS] });
    });
  });

  it('restores FORCE RLS, so another tenant sees none of the backfilled rows', async () => {
    await inTx(async () => {
      const agent = await seed({ specs: [{ ...BASE, tools: [FILES] }], active: 1 });
      await reapply();
      const forced = await c.query(
        `SELECT relname FROM pg_class WHERE relforcerowsecurity = false AND oid IN
           ('registry.agent'::regclass, 'registry.agent_definition'::regclass,
            'registry.deployment'::regclass, 'policy."grant"'::regclass)`,
      );
      expect(forced.rows).toEqual([]);
      await asTenant(c, B);
      const params = [agent];
      for (const table of ['registry.agent_definition', 'registry.deployment', 'policy."grant"']) {
        const seen = await c.query(`SELECT 1 FROM ${table} WHERE agent_id = $1`, params);
        expect(seen.rowCount).toBe(0);
      }
      const owned = await c.query('SELECT 1 FROM registry.agent WHERE id = $1', params);
      expect(owned.rowCount).toBe(0);
    });
  });
});

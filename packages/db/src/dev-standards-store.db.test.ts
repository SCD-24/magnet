import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEV_STANDARDS,
  DevStandardsDoc,
  STANDARDS_DOC_MAX_BYTES,
  STANDARD_GROUPS,
  STANDARD_NOTES_MAX,
  STANDARD_TEXT_MAX,
  STYLE_TEXT_KEYS,
} from '@magnet/api-contract/dev-standards';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  dbUrl,
  expectDenied,
  fixture,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import {
  PLAN_OWNER_ROLE,
  PLAN_REFUSAL_STATE,
  asOwner,
  asRole,
  planTx,
} from './__fixtures__/plan.js';

const FILE = '0216_dev_standards_store.sql';
const AGENT = fixture('RS1');
const REPO = 'git.example.org/team/app';
const PUT_SQL = 'SELECT runtime.repo_standard_put($1, $2, $3, $4::jsonb) AS r';
const ROW_SQL = `INSERT INTO runtime.repo_standard (user_id, repo_key, doc, doc_sha256)
  VALUES ($1, $2, '{}', $3)`;
const SHA = 'c'.repeat(64);

type PutAnswer = { sha256: string; state: string; loosens: number } | null;

/** Stores `doc` as the repo standards of `user` through repo_standard_put, as the owner. */
async function put(c: pg.Client, user: string, doc: unknown): Promise<PutAnswer> {
  const rows = await asOwner<{ r: PutAnswer }>(c, user, PUT_SQL, [
    user,
    AGENT,
    REPO,
    JSON.stringify(doc),
  ]);
  return rows[0]!.r;
}

/** Answers runtime.dev_standards_valid for `doc`, as the owner. */
async function valid(c: pg.Client, doc: unknown): Promise<boolean> {
  const rows = await asOwner<{ r: boolean }>(c, A, 'SELECT runtime.dev_standards_valid($1) AS r', [
    JSON.stringify(doc),
  ]);
  return rows[0]!.r;
}

const FULL = {
  coding: {
    max_file_lines: 400,
    max_function_lines: 25,
    max_nesting: 3,
    naming: 'camelCase',
    comments: 'Why only.',
    notes: 'n',
  },
  testing: {
    tests_with_change: true,
    failing_test_first_for_bugfix: false,
    min_coverage_percent: 80,
    test_naming: 'it reads',
  },
  security: { no_secrets_in_code: true, validate_outside_input: true, dependency_policy: 'Ask.' },
  version_control: { commit_style: 'Imperative.', small_commits: true, branch_naming: 'a/b' },
  documentation: { docs_with_change: true, public_api_docs: true, doc_style: 'Plain.' },
  performance: { no_quadratic_on_unbounded_input: true, performance_notes: 'Measure.' },
  error_handling: { no_silent_catch: true, error_style: 'Typed errors.' },
};

const NOTE_GROUPS = STANDARD_GROUPS.slice(0, 6).map((group) => group.id);
const CJK = '中';

/** A valid document whose compact JSON is exactly `bytes` long: 3-byte notes, a few set keys. */
function docOfBytes(bytes: number): Record<string, Record<string, unknown>> {
  const doc = (notes: string[]) => ({
    ...Object.fromEntries(NOTE_GROUPS.map((id, i) => [id, { notes: notes[i] }])),
    coding: { max_file_lines: 400, notes: notes[0] },
    testing: { tests_with_change: true, notes: notes[1] },
  });
  const empty = NOTE_GROUPS.map(() => '');
  const room = bytes - Buffer.byteLength(JSON.stringify(doc(empty)));
  let wide = Math.floor(room / Buffer.byteLength(CJK));
  const notes = NOTE_GROUPS.map(() => {
    const n = Math.min(STANDARD_NOTES_MAX, wide);
    wide -= n;
    return CJK.repeat(n);
  });
  notes[notes.length - 1] += 'a'.repeat(room % Buffer.byteLength(CJK));
  return doc(notes);
}

/**
 * Spaces jsonb's text form adds over compact JSON for the largest catalogue-valid document: every
 * group, every key of it and one `notes` member per group. With G groups and M members inside the
 * groups, ':' follows each group name and member name (G + M) and ',' separates the groups
 * (G - 1) and the members inside each group (M - G): (G + M) + (M - 1). For 7 groups and 22 keys:
 * M = 22 + 7 = 29, ':' = 36, ',' = 6 + 22 = 28, total 64.
 */
function maxJsonbExtraSpaces(catalogue: Readonly<Record<string, object>>): number {
  const groups = Object.keys(catalogue).length;
  const members = Object.values(catalogue).reduce((n, g) => n + Object.keys(g).length + 1, 0);
  return groups + members + (members - 1);
}

const BOUND_RE = /octet_length\(p_doc::text\)\s*<=\s*(\d+)/;

describe('maxJsonbExtraSpaces', () => {
  it('counts 64 for the catalogue and grows with it', () => {
    expect(maxJsonbExtraSpaces(DEV_STANDARDS)).toBe(64);
    expect(maxJsonbExtraSpaces({ ...DEV_STANDARDS, extra: { one: {} } })).toBe(69); // G = 8, M = 29 + 2 = 31: 39 + 30
  });
});

describe.skipIf(!dbUrl)('dev standards store (0216, integration)', () => {
  it('applies again without change', async () => {
    await planTx(async (c) => {
      await reapplyMigrationSql(c, readFileSync(resolve(migrationsDir, FILE), 'utf8'));
      await reapplyMigrationSql(c, readFileSync(resolve(migrationsDir, FILE), 'utf8'));
      expect(await valid(c, FULL)).toBe(true);
    });
  });

  it('forces row-level security, is owned by runtime_owner and isolates tenants', async () => {
    await planTx(async (c) => {
      const res = await c.query(
        `SELECT pg_get_userbyid(r.relowner) AS owner, r.relrowsecurity AS rls,
           r.relforcerowsecurity AS forced FROM pg_class r
         WHERE r.oid = 'runtime.repo_standard'::regclass`,
      );
      expect(res.rows[0]).toEqual({ owner: 'runtime_owner', rls: true, forced: true });
      await put(c, A, { coding: { max_nesting: 3 } });
      await put(c, B, { coding: { max_nesting: 4 } });
      const rows = await c.query('SELECT user_id FROM runtime.repo_standard');
      expect(rows.rows).toEqual([{ user_id: B }]);
      await expectDenied(c, ROW_SQL, [A, 'other', SHA], PG_INSUFFICIENT_PRIVILEGE);
      await asRole(c, PLAN_OWNER_ROLE, NO_TENANT);
      expect((await c.query('SELECT 1 FROM runtime.repo_standard')).rows).toEqual([]);
    });
  });

  it('lets platform_api_plans read and not write; runtime_service and agents read nothing', async () => {
    await planTx(async (c) => {
      await put(c, A, { coding: { max_nesting: 3 } });
      await asRole(c, 'platform_api_plans', A);
      const seen = await c.query('SELECT repo_key FROM runtime.repo_standard');
      expect(seen.rows).toEqual([{ repo_key: REPO }]);
      await expectDenied(c, ROW_SQL, [A, 'other', SHA], PG_INSUFFICIENT_PRIVILEGE);
      for (const sql of [
        'UPDATE runtime.repo_standard SET tainted = false',
        'DELETE FROM runtime.repo_standard',
      ]) {
        await expectDenied(c, sql, [], PG_INSUFFICIENT_PRIVILEGE);
      }
      for (const role of ['runtime_service', 'agent_worker_plan']) {
        await asRole(c, role, A);
        await expectDenied(c, 'SELECT 1 FROM runtime.repo_standard', [], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(c, PUT_SQL, [A, AGENT, REPO, '{}'], PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });

  it('holds the catalogue of the contract key by key, with its style list', async () => {
    await planTx(async (c) => {
      const rows = await asOwner(c, A, 'SELECT * FROM runtime.dev_standard_spec()');
      const expected = STANDARD_GROUPS.flatMap(({ id }) =>
        Object.entries(DEV_STANDARDS[id]).map(([key, spec]) => ({
          grp: id,
          key,
          kind: spec.kind,
          stricter: spec.stricter ?? null,
          min_value: spec.min ?? null,
          max_value: spec.max ?? null,
          style: STYLE_TEXT_KEYS.some((s) => s.group === id && s.key === key),
        })),
      );
      expect(rows).toEqual(expected);
    });
  });

  it('bounds the jsonb text size at the contract limit plus the catalogue spacing', async () => {
    await planTx(async (c) => {
      const res = await c.query(
        "SELECT pg_get_functiondef('runtime.dev_standards_valid(jsonb)'::regprocedure) AS def",
      );
      const bound = BOUND_RE.exec(String(res.rows[0].def))?.[1];
      if (bound === undefined) throw new Error('no octet_length bound in dev_standards_valid');
      expect(Number(bound)).toBeGreaterThanOrEqual(
        STANDARDS_DOC_MAX_BYTES + maxJsonbExtraSpaces(DEV_STANDARDS),
      );
    });
  });

  it('accepts {} and a full document', async () => {
    await planTx(async (c) => {
      expect(await valid(c, {})).toBe(true);
      expect(await valid(c, FULL)).toBe(true);
    });
  });

  it.each([
    ['not an object', []],
    ['unknown group', { style: {} }],
    ['group not an object', { coding: 3 }],
    ['unknown key', { coding: { tabs: 2 } }],
    ['number below range', { coding: { max_file_lines: 49 } }],
    ['number above range', { testing: { min_coverage_percent: 101 } }],
    ['fraction', { coding: { max_nesting: 2.5 } }],
    ['wrong kind', { security: { no_secrets_in_code: 'yes' } }],
    ['empty text', { coding: { naming: '' } }],
    ['long text', { coding: { naming: 'x'.repeat(STANDARD_TEXT_MAX + 1) } }],
    ['long note', { coding: { notes: 'x'.repeat(STANDARD_NOTES_MAX + 1) } }],
  ])('refuses %s', async (_name, doc) => {
    await planTx(async (c) => {
      expect(await valid(c, doc)).toBe(false);
    });
  });

  it('takes a document of exactly 16000 compact bytes, as the contract does', async () => {
    await planTx(async (c) => {
      const exact = docOfBytes(STANDARDS_DOC_MAX_BYTES);
      expect(Buffer.byteLength(JSON.stringify(exact))).toBe(STANDARDS_DOC_MAX_BYTES);
      expect(DevStandardsDoc.safeParse(exact).success).toBe(true);
      expect(await valid(c, exact)).toBe(true);
      const over = docOfBytes(STANDARDS_DOC_MAX_BYTES + 1);
      expect(Buffer.byteLength(JSON.stringify(over))).toBe(STANDARDS_DOC_MAX_BYTES + 1);
      expect(DevStandardsDoc.safeParse(over).success).toBe(false);
    });
  });

  it('refuses a document over 16000 bytes', async () => {
    await planTx(async (c) => {
      const note = '中'.repeat(STANDARD_NOTES_MAX);
      expect(await valid(c, { coding: { notes: note }, testing: { notes: note } })).toBe(true);
      const doc = Object.fromEntries(STANDARD_GROUPS.map((group) => [group.id, { notes: note }]));
      expect(await valid(c, doc)).toBe(false);
    });
  });
});

describe.skipIf(!dbUrl)('repo_standard_put (0216, integration)', () => {
  it('stores the doc with its sha256 and answers the state and loosens count', async () => {
    await planTx(async (c) => {
      const doc = { coding: { max_nesting: 3 }, security: { dependency_policy: 'Ask.' } };
      const answer = await put(c, A, doc);
      const rows = await asOwner(
        c,
        A,
        `SELECT doc, doc_sha256, agent_id, tainted, approved_sha256, approved_loosens, rejected
         FROM runtime.repo_standard WHERE repo_key = $1`,
        [REPO],
      );
      expect(rows).toEqual([
        {
          doc,
          doc_sha256: answer!.sha256,
          agent_id: AGENT,
          tainted: true,
          approved_sha256: null,
          approved_loosens: [],
          rejected: [],
        },
      ]);
      expect(answer).toEqual({
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        state: 'pending',
        loosens: 1,
      });
      expect(await put(c, A, { coding: { max_nesting: 3 } })).toMatchObject({
        state: 'applied',
        loosens: 0,
      });
    });
  });

  it('answers one sha256 for two key orders of one document', async () => {
    await planTx(async (c) => {
      const first = await put(c, A, { coding: { max_nesting: 3, naming: 'a' }, testing: {} });
      const second = await put(c, A, { testing: {}, coding: { naming: 'a', max_nesting: 3 } });
      expect(second!.sha256).toBe(first!.sha256);
    });
  });

  it('keeps the approval columns when the doc changes', async () => {
    await planTx(async (c) => {
      const first = await put(c, A, { security: { dependency_policy: 'Ask.' } });
      const approved = [{ group: 'security', key: 'dependency_policy', repo_value: 'Ask.' }];
      await asOwner(
        c,
        A,
        `UPDATE runtime.repo_standard SET approved_sha256 = $1, approved_loosens = $2,
           rejected = $3`,
        [first!.sha256, JSON.stringify(approved), JSON.stringify([SHA])],
      );
      const second = await put(c, A, { security: { dependency_policy: 'Never.' } });
      expect(second).toMatchObject({ state: 'pending', loosens: 1 });
      const rows = await asOwner(
        c,
        A,
        'SELECT approved_sha256, approved_loosens, rejected, doc_sha256 FROM runtime.repo_standard',
      );
      expect(rows).toEqual([
        {
          approved_sha256: first!.sha256,
          approved_loosens: approved,
          rejected: [SHA],
          doc_sha256: second!.sha256,
        },
      ]);
    });
  });

  it('deletes the row for an empty document', async () => {
    await planTx(async (c) => {
      await put(c, A, { coding: { max_nesting: 3 } });
      expect(await put(c, A, { coding: {} })).toBeNull();
      expect(await asOwner(c, A, 'SELECT 1 FROM runtime.repo_standard')).toEqual([]);
    });
  });

  it('refuses a document that does not fit with plan_invalid', async () => {
    await planTx(async (c) => {
      await asRole(c, PLAN_OWNER_ROLE, A);
      await c.query('SAVEPOINT bad');
      await expect(
        c.query(PUT_SQL, [A, AGENT, REPO, JSON.stringify({ coding: { tabs: 2 } })]),
      ).rejects.toMatchObject({ code: PLAN_REFUSAL_STATE, message: 'plan_invalid' });
      await c.query('ROLLBACK TO bad');
      expect(await asOwner(c, A, 'SELECT 1 FROM runtime.repo_standard')).toEqual([]);
    });
  });
});

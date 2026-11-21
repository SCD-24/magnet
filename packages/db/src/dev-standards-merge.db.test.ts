import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { A, dbUrl, fixture } from './__fixtures__/db.js';
import { asOwner, planTx } from './__fixtures__/plan.js';

const AGENT = fixture('SM1');
const OTHER_AGENT = fixture('SM2');
const REPO = 'git.example.org/team/app';
const SETTING_SQL = `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
  VALUES ($1, $2, $3, 'standards', $4::jsonb)`;

type Entry = {
  group: string;
  key: string;
  value?: unknown;
  user_value?: unknown;
  repo_value?: unknown;
};
type Effect = { apply: Entry[]; pending: Entry[] };
type Merged = {
  groups: Record<string, Record<string, { value: unknown; source: string }>>;
  notes: Record<string, { text: string; source: string }[]>;
  rules: Record<string, number>;
  repo: { sha256: string; state: string; loosens: Entry[]; updated_at: string } | null;
};

/** Runs runtime.dev_standards_effect(base, repo) as the owner. */
async function effect(c: pg.Client, base: unknown, repo: unknown): Promise<Effect> {
  const rows = await asOwner<{ r: Effect }>(
    c,
    A,
    'SELECT runtime.dev_standards_effect($1, $2) AS r',
    [JSON.stringify(base), JSON.stringify(repo)],
  );
  return rows[0]!.r;
}

/** Writes the standards doc of `user` at `scope` ('' for the user, else the agent id). */
async function setStandards(c: pg.Client, scopeId: string, doc: unknown): Promise<void> {
  await asOwner(c, A, SETTING_SQL, [
    A,
    scopeId === '' ? 'user' : 'agent',
    scopeId,
    JSON.stringify(doc),
  ]);
}

/** Stores `doc` as the repo standards of A through repo_standard_put. */
async function putRepo(c: pg.Client, doc: unknown): Promise<void> {
  await asOwner(c, A, 'SELECT runtime.repo_standard_put($1, $2, $3, $4::jsonb)', [
    A,
    AGENT,
    REPO,
    JSON.stringify(doc),
  ]);
}

/** Answers runtime.dev_standards_merged for A, AGENT and the repo. */
async function merged(c: pg.Client, repo: string | null = REPO): Promise<Merged> {
  const rows = await asOwner<{ r: Merged }>(
    c,
    A,
    'SELECT runtime.dev_standards_merged($1, $2, $3) AS r',
    [A, AGENT, repo],
  );
  return rows[0]!.r;
}

/** Sets the approval columns of A's repo row as the table owner (decide is 0217). */
async function approve(c: pg.Client, list: Entry[]): Promise<void> {
  await asOwner(
    c,
    A,
    'UPDATE runtime.repo_standard SET approved_sha256 = doc_sha256, approved_loosens = $1',
    [JSON.stringify(list)],
  );
}

const keys = (list: Entry[]) => list.map((e) => `${e.group}.${e.key}`);

describe.skipIf(!dbUrl)('dev_standards_effect (0216, integration)', () => {
  it('applies a stricter, an equal number and a number for a key the user left empty', async () => {
    await planTx(async (c) => {
      const base = { coding: { max_file_lines: 400 }, testing: { min_coverage_percent: 80 } };
      const eff = await effect(c, base, {
        coding: { max_file_lines: 300, max_nesting: 9 },
        testing: { min_coverage_percent: 80 },
      });
      expect(keys(eff.apply).sort()).toEqual([
        'coding.max_file_lines',
        'coding.max_nesting',
        'testing.min_coverage_percent',
      ]);
      expect(eff.pending).toEqual([]);
      expect((await effect(c, base, { coding: { max_file_lines: 400 } })).apply).toEqual([
        { group: 'coding', key: 'max_file_lines', value: 400 },
      ]);
    });
  });

  it('keeps a weaker number pending', async () => {
    await planTx(async (c) => {
      const eff = await effect(
        c,
        { testing: { min_coverage_percent: 80 } },
        {
          testing: { min_coverage_percent: 70 },
        },
      );
      expect(eff).toEqual({
        apply: [],
        pending: [
          { group: 'testing', key: 'min_coverage_percent', user_value: 80, repo_value: 70 },
        ],
      });
    });
  });

  it('applies a switch set to true and drops one set to false, also over a user true', async () => {
    await planTx(async (c) => {
      const on = await effect(
        c,
        { security: { no_secrets_in_code: false } },
        {
          security: { no_secrets_in_code: true },
        },
      );
      expect(keys(on.apply)).toEqual(['security.no_secrets_in_code']);
      for (const base of [{}, { security: { no_secrets_in_code: true } }]) {
        const off = await effect(c, base, { security: { no_secrets_in_code: false } });
        expect(off).toEqual({ apply: [], pending: [] });
      }
    });
  });

  it('applies a style text for an empty key and keeps a differing one pending', async () => {
    await planTx(async (c) => {
      const empty = await effect(c, {}, { coding: { naming: 'snake_case' } });
      expect(empty).toEqual({
        apply: [{ group: 'coding', key: 'naming', value: 'snake_case' }],
        pending: [],
      });
      const differ = await effect(
        c,
        { coding: { naming: 'camelCase' } },
        {
          coding: { naming: 'snake_case' },
        },
      );
      expect(differ).toEqual({
        apply: [],
        pending: [
          { group: 'coding', key: 'naming', user_value: 'camelCase', repo_value: 'snake_case' },
        ],
      });
    });
  });

  it('keeps dependency_policy, performance_notes and a note pending with nothing set', async () => {
    await planTx(async (c) => {
      const eff = await effect(
        c,
        {},
        {
          security: { dependency_policy: 'Ask first.' },
          performance: { performance_notes: 'Measure.' },
          coding: { notes: 'A note.' },
        },
      );
      expect(eff.apply).toEqual([]);
      expect(keys(eff.pending).sort()).toEqual([
        'coding.notes',
        'performance.performance_notes',
        'security.dependency_policy',
      ]);
      expect(eff.pending.every((e) => e.user_value === null)).toBe(true);
    });
  });
});

describe.skipIf(!dbUrl)('dev_standards_merged (0216, integration)', () => {
  it('answers the user doc alone, with its note and rules', async () => {
    await planTx(async (c) => {
      await setStandards(c, '', { coding: { max_nesting: 3, notes: 'Mine.' } });
      expect(await merged(c, null)).toEqual({
        groups: { coding: { max_nesting: { value: 3, source: 'user' } } },
        notes: { coding: [{ text: 'Mine.', source: 'user' }] },
        rules: { maxNesting: 3 },
        repo: null,
      });
    });
  });

  it('lets the agent override the user per key, and not another agent', async () => {
    await planTx(async (c) => {
      await setStandards(c, '', { coding: { max_nesting: 3, naming: 'camelCase' } });
      await setStandards(c, AGENT, { coding: { max_nesting: 2 } });
      await setStandards(c, OTHER_AGENT, { coding: { naming: 'other' } });
      const m = await merged(c, null);
      expect(m.groups).toEqual({
        coding: {
          max_nesting: { value: 2, source: 'agent' },
          naming: { value: 'camelCase', source: 'user' },
        },
      });
    });
  });

  it('reads an invalid stored user doc as empty', async () => {
    await planTx(async (c) => {
      await setStandards(c, '', { coding: { max_nesting: 99 } });
      expect(await merged(c, null)).toEqual({ groups: {}, notes: {}, rules: {}, repo: null });
    });
  });

  it('marks applied repo values with source repo and lists only set rules', async () => {
    await planTx(async (c) => {
      await setStandards(c, '', { coding: { max_file_lines: 400 } });
      await putRepo(c, { coding: { max_file_lines: 300, comments: 'Why.' } });
      const m = await merged(c);
      expect(m.groups).toEqual({
        coding: {
          max_file_lines: { value: 300, source: 'repo' },
          comments: { value: 'Why.', source: 'repo' },
        },
      });
      expect(m.rules).toEqual({ maxFileLines: 300 });
      expect(m.repo).toMatchObject({ state: 'applied', loosens: [] });
    });
  });

  it('leaves out every pending value and the repo note until the approval covers them', async () => {
    await planTx(async (c) => {
      await setStandards(c, '', { coding: { naming: 'camelCase', notes: 'Mine.' } });
      await putRepo(c, {
        coding: { naming: 'snake_case', notes: 'Theirs.', max_nesting: 4 },
        security: { dependency_policy: 'Any.' },
      });
      const waiting = await merged(c);
      expect(waiting.groups).toEqual({
        coding: {
          naming: { value: 'camelCase', source: 'user' },
          max_nesting: { value: 4, source: 'repo' },
        },
      });
      expect(waiting.notes).toEqual({ coding: [{ text: 'Mine.', source: 'user' }] });
      expect(waiting.repo!.state).toBe('pending');
      expect(keys(waiting.repo!.loosens).sort()).toEqual([
        'coding.naming',
        'coding.notes',
        'security.dependency_policy',
      ]);
      const list = waiting.repo!.loosens.map(({ group, key, repo_value }) => ({
        group,
        key,
        repo_value,
      }));
      await approve(c, list.slice(1));
      expect((await merged(c)).repo!.state).toBe('pending');
      await approve(c, list);
      const done = await merged(c);
      expect(done.repo!.state).toBe('applied');
      expect(done.groups['coding']!['naming']).toEqual({ value: 'snake_case', source: 'repo' });
      expect(done.groups['security']).toEqual({
        dependency_policy: { value: 'Any.', source: 'repo' },
      });
      expect(done.notes).toEqual({
        coding: [
          { text: 'Mine.', source: 'user' },
          { text: 'Theirs.', source: 'repo' },
        ],
      });
    });
  });

  it('answers state rejected when the doc sha256 is in rejected', async () => {
    await planTx(async (c) => {
      await putRepo(c, { security: { dependency_policy: 'Any.' } });
      await asOwner(
        c,
        A,
        'UPDATE runtime.repo_standard SET rejected = jsonb_build_array(doc_sha256)',
      );
      expect((await merged(c)).repo!.state).toBe('rejected');
    });
  });
});

describe.skipIf(!dbUrl)('dev_standards_repo_ok (0216, integration)', () => {
  const OK_SQL = `SELECT runtime.dev_standards_repo_ok(r, $1) AS r
    FROM runtime.repo_standard r WHERE r.repo_key = $2`;

  /** Answers repo_ok for A's row and `pending`. */
  async function ok(c: pg.Client, pending: Entry[]): Promise<boolean> {
    const rows = await asOwner<{ r: boolean }>(c, A, OK_SQL, [JSON.stringify(pending), REPO]);
    return rows[0]!.r;
  }

  it('is false when the approved list lacks one current pending entry, true when it holds all', async () => {
    await planTx(async (c) => {
      await putRepo(c, { security: { dependency_policy: 'Any.' } });
      const one = { group: 'security', key: 'dependency_policy', repo_value: 'Any.' };
      const two = { group: 'coding', key: 'notes', repo_value: 'Theirs.' };
      const pending = [
        { ...one, user_value: null },
        { ...two, user_value: null },
      ];
      expect(await ok(c, [])).toBe(true);
      expect(await ok(c, pending)).toBe(false);
      await approve(c, [one]);
      expect(await ok(c, pending)).toBe(false);
      await approve(c, [one, two]);
      expect(await ok(c, pending)).toBe(true);
      await asOwner(c, A, `UPDATE runtime.repo_standard SET approved_sha256 = $1`, [
        'd'.repeat(64),
      ]);
      expect(await ok(c, pending)).toBe(false);
    });
  });
});

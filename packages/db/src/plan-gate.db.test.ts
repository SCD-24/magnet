import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  dbUrl,
  expectDenied,
  fixture,
  PG_INSUFFICIENT_PRIVILEGE,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { oldDevSettingsTx } from './__fixtures__/old-dev-settings.js';
import { asOwner, asRole, planTx, readPlan, setTaskStatus } from './__fixtures__/plan.js';
import {
  clause,
  failing,
  facts,
  finishGate,
  type GateAnswer,
  type GatePlan,
  HEAD,
  OTHER_COMMIT,
  readGate,
  readRun,
  REMOTE,
  seedDevSetting,
  seedGatePlan,
  seedGateRun,
} from './__fixtures__/plan-gate.js';
import { BASE_SHA } from './__fixtures__/plan-review.js';
import { insertRow, RUNTIME_ROLE, seedRepoSetting } from './__fixtures__/repo-checks.js';

const MIGRATION_FILE = '0199_plan_gate_functions.sql';
const U = fixture('GA');
const OTHER_USER = fixture('GB');
const AGENT = fixture('GC');
const LOCAL_KEY = `local:${AGENT}:~/work/app`;
const MAX_LIST = 50;
const MAX_PATH = 300;
const CLAUSE_IDS = [
  'tasks',
  'checks',
  'review',
  'findings',
  'secrets',
  'base',
  'approval',
  'check_files',
];

type Row = Record<string, unknown>;
type Breaker = (c: pg.Client, p: GatePlan) => Promise<Row>;

/** A seeded plan and a running gate run on HEAD (args `args`). */
async function ready(
  c: pg.Client,
  args?: Row,
  extra: Row = {},
): Promise<GatePlan & { run: string }> {
  const p = await seedGatePlan(c, U, AGENT, extra);
  const run = await seedGateRun(c, U, { agentId: AGENT, planId: p.planId }, { args });
  return { ...p, run };
}

const owner = (c: pg.Client, sql: string, params: unknown[]): Promise<Row[]> =>
  asOwner(c, U, sql, params);

/** For each clause, a change of a ready plan that makes that clause, and only it, fail. */
const BREAKERS: [string, Breaker][] = [
  [
    'tasks',
    async (c, p) => {
      await setTaskStatus(c, U, p.planId, 't1', 'started');
      return facts();
    },
  ],
  [
    'checks',
    async (c, p) => {
      const sql =
        "UPDATE runtime.verify_run SET commit_sha = $2 WHERE plan_id = $1 AND kind = 'verify'";
      await owner(c, sql, [p.planId, OTHER_COMMIT]);
      return facts();
    },
  ],
  [
    'review',
    async (c, p) => {
      await owner(c, "UPDATE runtime.plan_review SET verdict = 'changes_requested' WHERE id = $1", [
        p.reviewId,
      ]);
      return facts();
    },
  ],
  [
    'findings',
    async (c, p) => {
      const row = { id: randomUlid(), plan_id: p.planId, user_id: U, review_id: p.reviewId };
      await insertRow(c, U, 'plan_finding', { ...row, severity: 'blocking', text: 'Breaks.' });
      return facts();
    },
  ],
  ['secrets', () => Promise.resolve(facts({ secrets_clean: false, secrets_count: 2 }))],
  ['base', () => Promise.resolve(facts({ base_is_ancestor: false }))],
  [
    'approval',
    async (c, p) => {
      await owner(c, 'UPDATE runtime.plan SET approval_required = true WHERE id = $1', [p.planId]);
      return facts();
    },
  ],
  ['check_files', () => Promise.resolve(facts({ check_files: ['package.json'] }))],
];

describe.skipIf(!dbUrl)('plan gate finish (0199, integration)', () => {
  it('passes a clean gate, stores it and makes the plan ready to push', () =>
    planTx(async (c) => {
      const p = await ready(c);
      const res = await finishGate(c, U, p.run, facts());
      expect(res).toMatchObject({ required: false, ready: true, mode: 'push-only' });
      expect(res.gate).toMatchObject({ state: 'passed', commit: HEAD, check_files: [] });
      expect(res.gate.clauses.map((x) => [x.id, x.ok])).toEqual(CLAUSE_IDS.map((id) => [id, true]));
      expect(clause(res, 'base')!.detail).toContain(REMOTE.slice(0, 12));
      expect(res.plan).toMatchObject({ id: p.planId, status: 'ready_to_ship' });
      expect(await readPlan(c, U, p.planId)).toMatchObject({ ship_mode: 'push-only' });
      expect(await readGate(c, U, p.planId)).toMatchObject({
        user_id: U,
        commit_sha: HEAD,
        remote_base_sha: REMOTE,
        state: 'passed',
        acked_commit: null,
      });
      expect(await readRun(c, U, p.run)).toMatchObject({ state: 'passed', error: null });
    }));

  it('ships as a pull request with the PR tool and as local for a local repository', () =>
    planTx(async (c) => {
      const pr = await ready(c, { has_pr_tool: true });
      expect(await finishGate(c, U, pr.run, facts())).toMatchObject({ ready: true, mode: 'pr' });
      const local = await ready(c, undefined, { repo_key: LOCAL_KEY });
      const res = await finishGate(c, U, local.run, facts({ remote_base_sha: '' }));
      expect(res).toMatchObject({ ready: true, mode: 'local' });
      expect(await readGate(c, U, local.planId)).toMatchObject({ remote_base_sha: null });
    }));

  it('marks the plan tainted when the run is', () =>
    planTx(async (c) => {
      const p = await ready(c);
      await owner(c, 'UPDATE runtime.verify_run SET tainted = true WHERE id = $1', [p.run]);
      await finishGate(c, U, p.run, facts());
      expect(await readPlan(c, U, p.planId)).toMatchObject({ tainted: true });
    }));

  for (const [id, breaker] of BREAKERS) {
    it(`fails only the ${id} clause and leaves a gated plan open`, () =>
      planTx(async (c) => {
        await seedDevSetting(c, U, AGENT, { require_gate: true, force_with_lease: true });
        const p = await ready(c);
        const res = await finishGate(c, U, p.run, await breaker(c, p));
        expect(failing(res)).toEqual([id]);
        const state = id === 'check_files' ? 'needs_ack' : 'failed';
        expect(res).toMatchObject({ required: true, ready: false, mode: null });
        expect(res).toMatchObject({ force_with_lease: true, gate: { state } });
        expect((await readPlan(c, U, p.planId))['status']).toBe('open');
        expect(await readGate(c, U, p.planId)).toMatchObject({ state });
        expect((await readRun(c, U, p.run))['state']).toBe('failed');
      }));
  }

  it('fails base when the remote base is unknown or the base is not on it', () =>
    planTx(async (c) => {
      await seedDevSetting(c, U, AGENT);
      const p = await ready(c);
      const unknown = await finishGate(c, U, p.run, facts({ remote_base_sha: '' }));
      expect(clause(unknown, 'base')).toMatchObject({
        ok: false,
        detail: 'fetch the base branch, then ship again',
      });
      const again = await seedGateRun(c, U, { agentId: AGENT, planId: p.planId });
      const off = await finishGate(c, U, again, facts({ base_on_remote_base: false }));
      expect(clause(off, 'base')).toMatchObject({ ok: false });
      expect(clause(off, 'base')!.detail).toContain(REMOTE.slice(0, 12));
    }));

  it('counts skip markers and a cut change list against check_files, and cuts the files', () =>
    planTx(async (c) => {
      await seedDevSetting(c, U, AGENT);
      const p = await ready(c);
      const marker = await finishGate(c, U, p.run, facts({ skip_markers: ['it.skip('] }));
      expect(marker.gate.state).toBe('needs_ack');
      expect(clause(marker, 'check_files')!.detail).not.toContain('it.skip');
      const cut = await seedGateRun(c, U, { agentId: AGENT, planId: p.planId });
      const files = Array.from({ length: MAX_LIST + 1 }, (_, i) => `${'x'.repeat(MAX_PATH)}${i}`);
      const res = await finishGate(
        c,
        U,
        cut,
        facts({ check_files: files, changes_truncated: true }),
      );
      expect(res.gate.check_files).toHaveLength(MAX_LIST);
      expect(res.gate.check_files[0]).toBe('x'.repeat(MAX_PATH));
      expect(clause(res, 'check_files')!.detail).toContain('cut');
    }));

  it('reads the review clause from the newest recorded review of the commit', () =>
    planTx(async (c) => {
      await seedDevSetting(c, U, AGENT);
      const p = await ready(c);
      const older = "UPDATE runtime.plan_review SET recorded_at = '2020-01-01Z' WHERE id = $1";
      await owner(c, older, [p.reviewId]);
      const newer = randomUlid();
      const review = { id: newer, plan_id: p.planId, user_id: U, commit_sha: HEAD };
      const at = { base_sha: BASE_SHA, status: 'recorded', recorded_at: '2020-01-02Z' };
      await insertRow(c, U, 'plan_review', { ...review, ...at, verdict: 'changes_requested' });
      expect(failing(await finishGate(c, U, p.run, facts()))).toEqual(['review']);
      const verdict = 'UPDATE runtime.plan_review SET verdict = $2 WHERE id = $1';
      await owner(c, verdict, [p.reviewId, 'changes_requested']);
      await owner(c, verdict, [newer, 'pass']);
      const again = await seedGateRun(c, U, { agentId: AGENT, planId: p.planId });
      const res = await finishGate(c, U, again, facts());
      expect(res).toMatchObject({ ready: true, gate: { state: 'passed' } });
    }));

  it('accepts no checks set by the user instead of a verify run', () =>
    planTx(async (c) => {
      const p = await ready(c);
      await owner(c, "DELETE FROM runtime.verify_run WHERE plan_id = $1 AND kind = 'verify'", [
        p.planId,
      ]);
      await seedRepoSetting(c, U, true);
      expect(clause(await finishGate(c, U, p.run, facts()), 'checks')).toMatchObject({ ok: true });
    }));

  it('does not count a verify run with only a setup result', () =>
    planTx(async (c) => {
      const p = await ready(c);
      await owner(c, "UPDATE runtime.verify_result SET tier = 'setup' WHERE user_id = $1", [U]);
      expect(failing(await finishGate(c, U, p.run, facts()))).toEqual(['checks']);
    }));

  it('ships an ungated plan whose checks clause fails when the old ship checks pass', () =>
    planTx(async (c) => {
      const p = await ready(c);
      await owner(c, "DELETE FROM runtime.verify_run WHERE plan_id = $1 AND kind = 'verify'", [
        p.planId,
      ]);
      const res = await finishGate(c, U, p.run, facts());
      expect(res).toMatchObject({ required: false, ready: true, gate: { state: 'failed' } });
      expect(await readGate(c, U, p.planId)).toMatchObject({ state: 'failed' });
      expect((await readPlan(c, U, p.planId))['status']).toBe('ready_to_ship');
    }));

  it('leaves an ungated plan open when the old ship checks refuse', () =>
    planTx(async (c) => {
      const p = await ready(c);
      await setTaskStatus(c, U, p.planId, 't1', 'started');
      const res = await finishGate(c, U, p.run, facts());
      expect(res).toMatchObject({ required: false, ready: false, mode: null });
      expect((await readPlan(c, U, p.planId))['status']).toBe('open');
    }));

  it('refuses a finish on a paused plan without a raise: run failed, no gate row', () =>
    planTx(async (c) => {
      const p = await ready(c);
      await owner(c, "UPDATE runtime.plan SET status = 'paused' WHERE id = $1", [p.planId]);
      expect(await finishGate(c, U, p.run, facts())).toEqual({ refused: 'plan_not_open' });
      expect(await readRun(c, U, p.run)).toMatchObject({ state: 'failed', error: 'plan_not_open' });
      expect(await readGate(c, U, p.planId)).toBeUndefined();
    }));

  it('refuses facts out of shape, a run not running or of another kind, and another user', () =>
    planTx(async (c) => {
      const p = await ready(c);
      const refuse = async (user: string, f: unknown, code: string): Promise<void> => {
        await c.query('SAVEPOINT bad');
        await expect(finishGate(c, user, p.run, f)).rejects.toMatchObject({ message: code });
        await c.query('ROLLBACK TO bad');
      };
      const bad = [
        {},
        facts({ extra: 1 }),
        facts({ remote_base_sha: 'main' }),
        facts({ check_files: [1] }),
        facts({ secrets_count: -1 }),
        facts({ secrets_clean: 'yes' }),
      ];
      for (const f of bad) await refuse(U, f, 'plan_invalid');
      await refuse(OTHER_USER, facts(), 'plan_run_unknown');
      await owner(c, "UPDATE runtime.verify_run SET kind = 'resolve' WHERE id = $1", [p.run]);
      await refuse(U, facts(), 'plan_run_state');
      await owner(
        c,
        "UPDATE runtime.verify_run SET kind = 'gate', state = 'passed' WHERE id = $1",
        [p.run],
      );
      await refuse(U, facts(), 'plan_run_state');
      expect(await readGate(c, U, p.planId)).toBeUndefined();
    }));

  it('lets only runtime_service execute it and nobody the helpers', () =>
    planTx(async (c) => {
      const sql = 'SELECT runtime.plan_gate_finish($1, $2)';
      for (const role of ['agent_worker_plan', 'platform_api_plans']) {
        await asRole(c, role, U);
        await expectDenied(c, sql, [randomUlid(), '{}'], PG_INSUFFICIENT_PRIVILEGE);
      }
      await asRole(c, RUNTIME_ROLE, U);
      const helpers = [
        "SELECT runtime.agent_requires_gate('x', NULL)",
        "SELECT runtime.plan_gate_facts_ok('{}')",
        "SELECT runtime.plan_gate_state('[]')",
        "SELECT runtime.plan_gate_cut('[]')",
      ];
      for (const h of helpers) await expectDenied(c, h, [], PG_INSUFFICIENT_PRIVILEGE);
    }));

  it('re-applies twice in one transaction and still computes the gate', () =>
    oldDevSettingsTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      const p = await ready(c);
      const res: GateAnswer = await finishGate(c, U, p.run, facts());
      expect(res).toMatchObject({ ready: true, gate: { state: 'passed' } });
    }));
});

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
import { readDevSetting } from './__fixtures__/dev-settings.js';
import { oldDevSettingsTx } from './__fixtures__/old-dev-settings.js';
import { asOwner, asRole, callPlan, expectRefused, planTx, readPlan } from './__fixtures__/plan.js';
import {
  callAs,
  clause,
  expectGateRefused,
  facts,
  finishGate,
  type GatePlan,
  HEAD,
  OTHER_COMMIT,
  readGate,
  seedDevSetting,
  seedGatePlan,
  seedGateRun,
  USER_ROLE,
} from './__fixtures__/plan-gate.js';
import { insertRow } from './__fixtures__/repo-checks.js';

const MIGRATION_FILE = '0200_plan_gate_user_functions.sql';
const U = fixture('JA');
const OTHER_USER = fixture('JB');
const AGENT = fixture('JC');
const OTHER_AGENT = fixture('JD');
const ACK_SQL = 'SELECT runtime.plan_gate_ack($1, $2) AS r';
const SET_SQL = 'SELECT runtime.dev_agent_setting_set($1, $2, $3) AS r';
const CHECK_FILE = facts({ check_files: ['package.json'] });

type Row = Record<string, unknown>;

const ack = (c: pg.Client, planId: string, commit: string, user = U) =>
  callAs<Row>(c, USER_ROLE, user, ACK_SQL, [planId, commit]);

const refuseAck = (c: pg.Client, planId: string, commit: string, code: string, user = U) =>
  expectGateRefused(c, { role: USER_ROLE, user, sql: ACK_SQL, params: [planId, commit] }, code);

const setting = (c: pg.Client, agent: string, gate: boolean | null, lease: boolean | null) =>
  callAs<Row>(c, USER_ROLE, U, SET_SQL, [agent, gate, lease]);

/** A gated agent's plan whose gate waits for the acknowledgement of the check file on HEAD. */
async function waiting(c: pg.Client): Promise<GatePlan> {
  await seedDevSetting(c, U, AGENT);
  const p = await seedGatePlan(c, U, AGENT);
  const run = await seedGateRun(c, U, { agentId: AGENT, planId: p.planId });
  const res = await finishGate(c, U, run, CHECK_FILE);
  expect(res).toMatchObject({ ready: false, gate: { state: 'needs_ack' } });
  return p;
}

/** A new gate run of the plan at `commit`, finished with `f`. */
async function rerun(c: pg.Client, p: GatePlan, f: Row, commit = HEAD) {
  const run = await seedGateRun(c, U, { agentId: AGENT, planId: p.planId }, { commit });
  return finishGate(c, U, run, f);
}

const ship = (c: pg.Client, p: GatePlan) => callPlan(c, U, 'ship', p.lead, { plan: p.planId });

const gateRow = (p: GatePlan, state: string): Row => ({
  plan_id: p.planId,
  user_id: U,
  commit_sha: HEAD,
  state,
  clauses: [],
});

describe.skipIf(!dbUrl)('plan_ship_gates with the gate (0200, integration)', () => {
  it('refuses plan_gate_not_passed for a gated agent, even with a passed gate row', () =>
    planTx(async (c) => {
      await seedDevSetting(c, U, AGENT);
      const p = await seedGatePlan(c, U, AGENT);
      const call = { fn: 'ship' as const, taskId: p.lead, args: { plan: p.planId } };
      await expectRefused(c, U, call, 'plan_gate_not_passed');
      await insertRow(c, U, 'plan_gate', gateRow(p, 'failed'));
      await expectRefused(c, U, call, 'plan_gate_not_passed');
      await asOwner(c, U, "UPDATE runtime.plan_gate SET state = 'passed' WHERE plan_id = $1", [
        p.planId,
      ]);
      await expectRefused(c, U, call, 'plan_gate_not_passed');
      expect((await readPlan(c, U, p.planId))['status']).toBe('open');
    }));

  it('refuses to replay an old pass after a reopen; only a gate on the new head ships', () =>
    planTx(async (c) => {
      await seedDevSetting(c, U, AGENT);
      const p = await seedGatePlan(c, U, AGENT);
      expect(await rerun(c, p, facts())).toMatchObject({ ready: true, gate: { state: 'passed' } });
      await callPlan(c, U, 'state', p.lead, { plan: p.planId, to: 'reopen' });
      expect(await readGate(c, U, p.planId)).toMatchObject({ state: 'passed', commit_sha: HEAD });
      const call = { fn: 'ship' as const, taskId: p.lead, args: { plan: p.planId } };
      await expectRefused(c, U, call, 'plan_gate_not_passed');
      const stale = await rerun(c, p, facts(), OTHER_COMMIT);
      expect(stale).toMatchObject({ ready: false, gate: { state: 'failed' } });
      const moveTo = (sql: string) => asOwner(c, U, sql, [p.planId, OTHER_COMMIT]);
      await moveTo(
        "UPDATE runtime.verify_run SET commit_sha = $2 WHERE plan_id = $1 AND kind = 'verify'",
      );
      await moveTo('UPDATE runtime.plan_review SET commit_sha = $2 WHERE plan_id = $1');
      const fresh = await rerun(c, p, facts(), OTHER_COMMIT);
      expect(fresh).toMatchObject({ ready: true, gate: { state: 'passed', commit: OTHER_COMMIT } });
    }));

  it('leaves the old ship checks of an ungated agent as they were', () =>
    planTx(async (c) => {
      await seedDevSetting(c, U, AGENT, { require_gate: false });
      const p = await seedGatePlan(c, U, AGENT);
      expect((await ship(c, p)).plan.status).toBe('ready_to_ship');
    }));
});

describe.skipIf(!dbUrl)('plan_gate_ack (0200, integration)', () => {
  it('passes a waiting gate for the commit the user saw; the plan stays open', () =>
    planTx(async (c) => {
      const p = await waiting(c);
      await refuseAck(c, p.planId, OTHER_COMMIT, 'gate_changed');
      const res = await ack(c, p.planId, HEAD);
      expect(res).toMatchObject({ state: 'passed', commit: HEAD });
      const row = (await readGate(c, U, p.planId))!;
      expect(row).toMatchObject({ state: 'passed', acked_commit: HEAD });
      expect(row['acked_at']).not.toBeNull();
      const files = (row['clauses'] as Row[]).find((x) => x['id'] === 'check_files');
      expect(files).toEqual({ id: 'check_files', ok: true, detail: 'acknowledged by the user' });
      expect((await readPlan(c, U, p.planId))['status']).toBe('open');
    }));

  it('ships on the next finish of the same commit, and asks again on a new commit', () =>
    planTx(async (c) => {
      const p = await waiting(c);
      await ack(c, p.planId, HEAD);
      const same = await rerun(c, p, CHECK_FILE);
      expect(same).toMatchObject({ ready: true, gate: { state: 'passed' } });
      expect(clause(same, 'check_files')!.detail).toBe('acknowledged by the user');
      await asOwner(c, U, "UPDATE runtime.plan SET status = 'open' WHERE id = $1", [p.planId]);
      const next = await rerun(c, p, CHECK_FILE, OTHER_COMMIT);
      expect(clause(next, 'check_files')).toMatchObject({ ok: false });
      expect(next.ready).toBe(false);
      expect(await readGate(c, U, p.planId)).toMatchObject({ acked_commit: null, acked_at: null });
    }));

  it('drops the acknowledgement when only the remote base changed', () =>
    planTx(async (c) => {
      const p = await waiting(c);
      await ack(c, p.planId, HEAD);
      const moved = await rerun(c, p, { ...CHECK_FILE, remote_base_sha: 'f'.repeat(40) });
      expect(moved).toMatchObject({ ready: false, gate: { state: 'needs_ack' } });
      expect(await readGate(c, U, p.planId)).toMatchObject({
        remote_base_sha: 'f'.repeat(40),
        acked_commit: null,
      });
    }));

  it('refuses a gate not waiting, another user and no user', () =>
    planTx(async (c) => {
      const p = await seedGatePlan(c, U, AGENT);
      await refuseAck(c, p.planId, HEAD, 'gate_not_waiting');
      await insertRow(c, U, 'plan_gate', gateRow(p, 'failed'));
      await refuseAck(c, p.planId, HEAD, 'gate_not_waiting');
      await asOwner(c, U, "UPDATE runtime.plan_gate SET state = 'needs_ack' WHERE plan_id = $1", [
        p.planId,
      ]);
      await refuseAck(c, p.planId, HEAD, 'plan_not_found', OTHER_USER);
      await refuseAck(c, p.planId, HEAD, 'plan_not_found', '');
      await refuseAck(c, randomUlid(), HEAD, 'plan_not_found');
      expect(await readGate(c, U, p.planId)).toMatchObject({ state: 'needs_ack', acked_at: null });
    }));

  it('refuses gate_not_waiting on a shipped or abandoned plan', () =>
    planTx(async (c) => {
      const p = await waiting(c);
      for (const status of ['shipped', 'abandoned']) {
        const sql = 'UPDATE runtime.plan SET status = $2 WHERE id = $1';
        await asOwner(c, U, sql, [p.planId, status]);
        await refuseAck(c, p.planId, HEAD, 'gate_not_waiting');
      }
      expect(await readGate(c, U, p.planId)).toMatchObject({ state: 'needs_ack', acked_at: null });
    }));
});

describe.skipIf(!dbUrl)('dev_agent_setting_set (0200, integration)', () => {
  it('upserts the setting of the caller; NULL leaves a field', () =>
    planTx(async (c) => {
      expect(await setting(c, AGENT, null, true)).toMatchObject({
        user_id: U,
        agent_id: AGENT,
        require_gate: false,
        force_with_lease: true,
      });
      expect(await setting(c, AGENT, true, null)).toMatchObject({
        require_gate: true,
        force_with_lease: true,
      });
      expect(await setting(c, OTHER_AGENT, true, false)).toMatchObject({ agent_id: OTHER_AGENT });
      expect(await readDevSetting(c, OTHER_USER, 'agent', AGENT, 'require_gate')).toBeUndefined();
      expect(await readDevSetting(c, U, 'agent', AGENT, 'require_gate')).toBe(true);
    }));

  it('refuses no user and no agent', () =>
    planTx(async (c) => {
      const call = { role: USER_ROLE, sql: SET_SQL };
      await expectGateRefused(
        c,
        { ...call, user: '', params: [AGENT, true, null] },
        'plan_not_found',
      );
      await expectGateRefused(c, { ...call, user: U, params: [null, true, null] }, 'plan_invalid');
    }));
});

describe.skipIf(!dbUrl)('gate user functions: roles and re-apply (0200, integration)', () => {
  it('lets only platform_api_plans execute them and nobody plan_ship_gates', () =>
    planTx(async (c) => {
      for (const role of ['agent_worker_plan', 'runtime_service']) {
        await asRole(c, role, U);
        await expectDenied(c, ACK_SQL, [randomUlid(), HEAD], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(c, SET_SQL, [AGENT, true, null], PG_INSUFFICIENT_PRIVILEGE);
      }
      for (const role of ['agent_worker_plan', 'runtime_service', USER_ROLE]) {
        await asRole(c, role, U);
        const sql = 'SELECT runtime.plan_ship_gates(NULL::runtime.plan)';
        await expectDenied(c, sql, [], PG_INSUFFICIENT_PRIVILEGE);
      }
    }));

  it('re-applies twice in one transaction and still guards the old ship path', () =>
    oldDevSettingsTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      await seedDevSetting(c, U, AGENT);
      const p = await seedGatePlan(c, U, AGENT);
      const call = { fn: 'ship' as const, taskId: p.lead, args: { plan: p.planId } };
      await expectRefused(c, U, call, 'plan_gate_not_passed');
    }));
});

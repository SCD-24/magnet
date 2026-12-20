import { createHash } from 'node:crypto';
import type pg from 'pg';
import { expect } from 'vitest';
import { putDevSetting } from './dev-settings.js';
import { asOwner, asRole, PLAN_REFUSAL_STATE, PLAN_ROLE, type PlanArgs } from './plan.js';

export const REPO_KEY = 'git.example.org/team/app';
export const REPO_PATH = '~/code/app';
const SHA256_HEX_LENGTH = 64;
export const SHA256 = 'a'.repeat(SHA256_HEX_LENGTH);

type Row = Record<string, unknown>;

export type RunFn = 'verify_request' | 'checks_request';

export async function insertRow(c: pg.Client, user: string, table: string, row: Row): Promise<Row> {
  const cols = Object.keys(row);
  const marks = cols.map((_, i) => `$${i + 1}`).join(', ');
  const values = cols.map((k) => {
    const v = row[k];
    return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
  });
  const sql = `INSERT INTO runtime.${table} (${cols.join(', ')}) VALUES (${marks}) RETURNING *`;
  return (await asOwner(c, user, sql, values))[0]!;
}

export function seedCheck(c: pg.Client, user: string, extra: Row = {}): Promise<Row> {
  return insertRow(c, user, 'repo_check', {
    user_id: user,
    repo_key: REPO_KEY,
    id: 'unit',
    tier: 'fast',
    command: 'pnpm test',
    script_sha256: SHA256,
    approval_hash: SHA256,
    timeout_s: 600,
    ...extra,
  });
}

export function seedProposal(
  c: pg.Client,
  user: string,
  agent: string,
  extra: Row = {},
): Promise<Row> {
  return insertRow(c, user, 'repo_check_proposal', {
    user_id: user,
    repo_key: REPO_KEY,
    approval_hash: SHA256,
    check_id: 'unit',
    tier: 'fast',
    command: 'pnpm test',
    script_sha256: SHA256,
    timeout_s: 600,
    agent_id: agent,
    ...extra,
  });
}

export function seedRepoSetting(c: pg.Client, user: string, noChecks = true): Promise<Row> {
  return putDevSetting(c, user, 'repo', REPO_KEY, 'no_checks', noChecks);
}

export function seedRun(
  c: pg.Client,
  user: string,
  run: { id: string; agentId: string; planId: string },
  extra: Row = {},
): Promise<Row> {
  return insertRow(c, user, 'verify_run', {
    id: run.id,
    user_id: user,
    agent_id: run.agentId,
    plan_id: run.planId,
    kind: 'verify',
    state: 'passed',
    ...extra,
  });
}

export function seedResult(c: pg.Client, user: string, runId: string): Promise<Row> {
  return insertRow(c, user, 'verify_result', {
    run_id: runId,
    user_id: user,
    check_id: 'unit',
    attempt: 1,
    tier: 'fast',
    command: 'pnpm test',
  });
}

export function readRuns(c: pg.Client, user: string, planId: string): Promise<Row[]> {
  const sql = 'SELECT * FROM runtime.verify_run WHERE plan_id = $1 ORDER BY created_at, id';
  return asOwner(c, user, sql, [planId]);
}

export async function callRun<T = Row>(
  c: pg.Client,
  user: string,
  fn: RunFn,
  taskId: string,
  args: PlanArgs,
  tainted = false,
): Promise<T> {
  await asRole(c, PLAN_ROLE, user);
  const sql = `SELECT runtime.plan_${fn}($1, $2::jsonb, $3) AS r`;
  const res = await c.query<{ r: T }>(sql, [taskId, JSON.stringify(args), tainted]);
  return res.rows[0]!.r;
}

export const RUNTIME_ROLE = 'runtime_service';
const COMMIT_HEX_LENGTH = 40;
export const COMMIT = 'c'.repeat(COMMIT_HEX_LENGTH);

export type RuntimeFn = 'run_start' | 'run_fail' | 'checks_finish' | 'verify_finish';

export const sha256 = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

export function seedRunning(
  c: pg.Client,
  user: string,
  run: { id: string; agentId: string; planId: string },
  extra: Row = {},
): Promise<Row> {
  const started = { state: 'running', commit_sha: COMMIT, started_at: '2020-01-01T00:00:00Z' };
  return seedRun(c, user, run, { ...started, scope: 'wave', wave: 1, ...extra });
}

export async function checkHash(
  c: pg.Client,
  check: { tier: string; command: string; sha: string; timeout: number },
): Promise<string> {
  const sql = 'SELECT runtime.repo_check_hash($1, $2, $3, NULL, NULL, $4) AS h';
  const rows = await asOwner<{ h: string }>(c, '', sql, [
    check.tier,
    check.command,
    check.sha,
    check.timeout,
  ]);
  return rows[0]!.h;
}

export function readProposals(c: pg.Client, user: string): Promise<Row[]> {
  const sql = 'SELECT * FROM runtime.repo_check_proposal ORDER BY check_id, approval_hash';
  return asOwner(c, user, sql);
}

export async function callRuntime<T = Row>(
  c: pg.Client,
  user: string,
  fn: RuntimeFn,
  args: unknown[],
): Promise<T> {
  await asRole(c, RUNTIME_ROLE, user);
  const marks = args.map((_, i) => `$${i + 1}`).join(', ');
  const values = args.map((v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v));
  const res = await c.query<{ r: T }>(`SELECT runtime.plan_${fn}(${marks}) AS r`, values);
  return res.rows[0]!.r;
}

export async function expectRuntimeRefused(
  c: pg.Client,
  user: string,
  call: { fn: RuntimeFn; args: unknown[] },
  code: string,
): Promise<void> {
  await c.query('SAVEPOINT runtime_refused');
  await expect(callRuntime(c, user, call.fn, call.args)).rejects.toMatchObject({
    code: PLAN_REFUSAL_STATE,
    message: code,
  });
  await c.query('ROLLBACK TO runtime_refused');
}

export async function expectRunRefused(
  c: pg.Client,
  user: string,
  call: { fn: RunFn; taskId: string; args: PlanArgs },
  code: string,
): Promise<void> {
  await c.query('SAVEPOINT run_refused');
  await expect(callRun(c, user, call.fn, call.taskId, call.args)).rejects.toMatchObject({
    code: PLAN_REFUSAL_STATE,
    message: code,
  });
  await c.query('ROLLBACK TO run_refused');
}

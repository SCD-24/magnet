import { createHash } from 'node:crypto';
import type pg from 'pg';
import { expect } from 'vitest';
import { putDevSetting } from './dev-settings.js';
import { asOwner, asRole, PLAN_REFUSAL_STATE, PLAN_ROLE, type PlanArgs } from './plan.js';

/**
 * Shared helpers for the DB-gated tests of the repository checks store (0192) and the functions
 * built on it (0193 on): seeds of approved checks, proposals, the no-checks setting and verify
 * runs, written as the store's owner, and calls of the run requests as the agent worker.
 */

/** The repository key `createArgs` of plan.ts files a plan under. */
export const REPO_KEY = 'git.example.org/team/app';
/** A repository path that follows the rule of verify_run.repo_path. */
export const REPO_PATH = '~/code/app';
/** Hex digits of a sha256. */
const SHA256_HEX_LENGTH = 64;
/** A sha256 in the form the store keeps. */
export const SHA256 = 'a'.repeat(SHA256_HEX_LENGTH);

type Row = Record<string, unknown>;

/** A run request, named without its `runtime.plan_` prefix. */
export type RunFn = 'verify_request' | 'checks_request';

/**
 * Inserts `row` into runtime.`table` as the owner under `user` and returns the inserted row.
 * Objects and arrays are sent as JSON.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param table the table in schema runtime
 * @param row the columns and their values
 * @returns the inserted row
 */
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

/**
 * Seeds an approved check of `user` for REPO_KEY: a fast check `unit` unless `extra` says
 * otherwise.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param extra columns to override or add
 * @returns the inserted row
 */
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

/**
 * Seeds a pending check proposal of `agent` for REPO_KEY unless `extra` says otherwise.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param agent the proposing agent
 * @param extra columns to override or add
 * @returns the inserted row
 */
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

/**
 * Seeds the repository setting of `user` for REPO_KEY.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param noChecks whether the user said the repository has no checks
 * @returns the written store row
 */
export function seedRepoSetting(c: pg.Client, user: string, noChecks = true): Promise<Row> {
  return putDevSetting(c, user, 'repo', REPO_KEY, 'no_checks', noChecks);
}

/**
 * Seeds a verify run of the plan: a finished verify (state 'passed') unless `extra` says
 * otherwise.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param run the run id, its agent and its plan
 * @param extra columns to override or add
 * @returns the inserted row
 */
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

/**
 * Seeds one result row of a run: attempt 1 of the fast check `unit`.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param runId the run
 * @returns the inserted row
 */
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

/**
 * Reads the verify runs of a plan as the owner, oldest first.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param planId the plan
 * @returns the rows
 */
export function readRuns(c: pg.Client, user: string, planId: string): Promise<Row[]> {
  const sql = 'SELECT * FROM runtime.verify_run WHERE plan_id = $1 ORDER BY created_at, id';
  return asOwner(c, user, sql, [planId]);
}

/**
 * Calls a run request as the agent worker under `user`.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param fn the request, without its prefix
 * @param taskId the calling runtime task
 * @param args the function's p_args
 * @param tainted the function's p_tainted
 * @returns the function's jsonb result
 */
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

/** Role agent-runtime calls the result functions (0194, 0195) as. */
export const RUNTIME_ROLE = 'runtime_service';
/** Hex digits of a commit sha. */
const COMMIT_HEX_LENGTH = 40;
/** A commit in the form verify_run.commit_sha holds. */
export const COMMIT = 'c'.repeat(COMMIT_HEX_LENGTH);

/** A result function of agent-runtime, named without its `runtime.plan_` prefix. */
export type RuntimeFn = 'run_start' | 'run_fail' | 'checks_finish' | 'verify_finish';

/**
 * The sha256 of a script text, as hex.
 * @param text the script text
 * @returns the digest
 */
export const sha256 = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Seeds a running verify run of wave 1 at COMMIT unless `extra` says otherwise.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param run the run id, its agent and its plan
 * @param extra columns to override or add
 * @returns the inserted row
 */
export function seedRunning(
  c: pg.Client,
  user: string,
  run: { id: string; agentId: string; planId: string },
  extra: Row = {},
): Promise<Row> {
  const started = { state: 'running', commit_sha: COMMIT, started_at: '2020-01-01T00:00:00Z' };
  return seedRun(c, user, run, { ...started, scope: 'wave', wave: 1, ...extra });
}

/**
 * The approval hash of a check without affected_command and report_path, as the store computes it.
 * @param c the client holding the transaction
 * @param check the tier, command, script sha256 and timeout
 * @returns the hash
 */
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

/**
 * Reads the check proposals of `user` as the owner, by check id and hash.
 * @param c the client holding the transaction
 * @param user the tenant
 * @returns the rows
 */
export function readProposals(c: pg.Client, user: string): Promise<Row[]> {
  const sql = 'SELECT * FROM runtime.repo_check_proposal ORDER BY check_id, approval_hash';
  return asOwner(c, user, sql);
}

/**
 * Calls a result function as agent-runtime under `user`. Objects and arrays are sent as JSON.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param fn the function, without its prefix
 * @param args its arguments, in order
 * @returns the function's result
 */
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

/**
 * Expects a result function to refuse the call with exactly `code`, then restores the transaction.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param call the function and its arguments
 * @param code the error code
 */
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

/**
 * Expects a run request to refuse the call with exactly `code`, then restores the transaction.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param call the request, the calling task and its p_args
 * @param code the plan error code
 */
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

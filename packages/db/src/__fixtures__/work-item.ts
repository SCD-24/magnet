import type pg from 'pg';
import { expect } from 'vitest';
import { fixture, expectDenied, randomUlid } from './db.js';

/** Shared rows and helpers of the DB-gated tests of the work-item store (0260). */
const GIT_SHA_LENGTH = 40;
export const STORE_FILE = '0260_work_item_store.sql';
export const PG_NOT_NULL_VIOLATION = '23502';
export const PG_FK_VIOLATION = '23503';
export const SHA = 'a'.repeat(GIT_SHA_LENGTH);
export const OWNER = fixture('WK1');
export const OTHER = fixture('WK2');
export const THIRD = fixture('WK3');
export const PURGE_AGENT = 'SELECT runtime.purge_agent_work_items($1) AS n';
export const PURGE_DONE = 'SELECT runtime.purge_done_work_items($1::interval) AS n';
export const THIRTY_DAYS = '30 days';
export const TABLES = ['work_item', 'work_item_access', 'work_item_fact'];

export type Row = Record<string, unknown>;

/** The INSERT statement and parameters for `row` into runtime.`table`. */
export function insertSql(table: string, row: Row): [string, unknown[]] {
  const cols = Object.keys(row);
  const params = cols.map((_, i) => `$${i + 1}`).join(', ');
  return [
    `INSERT INTO runtime.${table} (${cols.join(', ')}) VALUES (${params})`,
    Object.values(row),
  ];
}

/** Inserts `row` into runtime.`table`. */
export async function insert(c: pg.Client, table: string, row: Row): Promise<void> {
  const [sql, params] = insertSql(table, row);
  await c.query(sql, params);
}

/** Expects the insert of `row` into runtime.`table` to fail with `code`. */
export async function expectInsertRefused(
  c: pg.Client,
  table: string,
  row: Row,
  code: string,
): Promise<void> {
  const [sql, params] = insertSql(table, row);
  await expectDenied(c, sql, params, code);
}

/** Expects the insert of `row` to fail on the named constraint. */
export async function expectConstraint(
  c: pg.Client,
  table: string,
  row: Row,
  constraint: string,
): Promise<void> {
  const [sql, params] = insertSql(table, row);
  await c.query('SAVEPOINT refused');
  await expect(c.query(sql, params)).rejects.toMatchObject({ constraint });
  await c.query('ROLLBACK TO refused');
}

/** A work_item row for `user`; `extra` overrides or adds columns. */
export function itemRow(user: string, extra: Row = {}): Row {
  return {
    id: randomUlid(),
    user_id: user,
    title: 'Fix the parser',
    owner_agent_id: OWNER,
    ...extra,
  };
}

/** Inserts an item and returns its id. */
export async function addItem(c: pg.Client, user: string, extra: Row = {}): Promise<string> {
  const row = itemRow(user, extra);
  await insert(c, 'work_item', row);
  return row['id'] as string;
}

/** A done item's columns. */
export const DONE = (at = 'now()'): Row => ({
  state: 'done',
  done_at: new Date(at === 'now()' ? Date.now() : at),
});

/** A work_item_access row. */
export function accessRow(user: string, item: string, extra: Row = {}): Row {
  return { item_id: item, user_id: user, agent_id: OTHER, via: 'handoff', ...extra };
}

/** A work_item_fact row. */
export function factRow(user: string, item: string, extra: Row = {}): Row {
  return {
    id: randomUlid(),
    item_id: item,
    user_id: user,
    claim: 'The parser test passes.',
    observer_agent_id: OWNER,
    source: 'self',
    ...extra,
  };
}

/** Row count of a query (`SELECT count(*)::int AS n ...`). */
export async function count(c: pg.Client, sql: string, params: unknown[] = []): Promise<number> {
  return (await c.query<{ n: number }>(sql, params)).rows[0]?.n ?? -1;
}

/** Row count of runtime.`table` in the current tenant, for `item` when given. */
export async function countOf(c: pg.Client, table: string, item?: string): Promise<number> {
  if (item === undefined) return count(c, `SELECT count(*)::int AS n FROM runtime.${table}`);
  const col = table === 'work_item' ? 'id' : 'item_id';
  return count(c, `SELECT count(*)::int AS n FROM runtime.${table} WHERE ${col} = $1`, [item]);
}

/** Whether `runtime.work_ref_ok` accepts the pair. */
export async function refOk(
  c: pg.Client,
  kind: string | null,
  value: string | null,
): Promise<unknown> {
  const res = await c.query('SELECT runtime.work_ref_ok($1, $2) AS ok', [kind, value]);
  return res.rows[0]?.ok;
}

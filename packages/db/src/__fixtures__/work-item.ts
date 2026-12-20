import type pg from 'pg';
import { expect } from 'vitest';
import { fixture, expectDenied, randomUlid } from './db.js';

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

export function insertSql(table: string, row: Row): [string, unknown[]] {
  const cols = Object.keys(row);
  const params = cols.map((_, i) => `$${i + 1}`).join(', ');
  return [
    `INSERT INTO runtime.${table} (${cols.join(', ')}) VALUES (${params})`,
    Object.values(row),
  ];
}

export async function insert(c: pg.Client, table: string, row: Row): Promise<void> {
  const [sql, params] = insertSql(table, row);
  await c.query(sql, params);
}

export async function expectInsertRefused(
  c: pg.Client,
  table: string,
  row: Row,
  code: string,
): Promise<void> {
  const [sql, params] = insertSql(table, row);
  await expectDenied(c, sql, params, code);
}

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

export function itemRow(user: string, extra: Row = {}): Row {
  return {
    id: randomUlid(),
    user_id: user,
    title: 'Fix the parser',
    owner_agent_id: OWNER,
    ...extra,
  };
}

export async function addItem(c: pg.Client, user: string, extra: Row = {}): Promise<string> {
  const row = itemRow(user, extra);
  await insert(c, 'work_item', row);
  return row['id'] as string;
}

export const DONE = (at = 'now()'): Row => ({
  state: 'done',
  done_at: new Date(at === 'now()' ? Date.now() : at),
});

export function accessRow(user: string, item: string, extra: Row = {}): Row {
  return { item_id: item, user_id: user, agent_id: OTHER, via: 'handoff', ...extra };
}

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

export async function count(c: pg.Client, sql: string, params: unknown[] = []): Promise<number> {
  return (await c.query<{ n: number }>(sql, params)).rows[0]?.n ?? -1;
}

export async function countOf(c: pg.Client, table: string, item?: string): Promise<number> {
  if (item === undefined) return count(c, `SELECT count(*)::int AS n FROM runtime.${table}`);
  const col = table === 'work_item' ? 'id' : 'item_id';
  return count(c, `SELECT count(*)::int AS n FROM runtime.${table} WHERE ${col} = $1`, [item]);
}

export async function refOk(
  c: pg.Client,
  kind: string | null,
  value: string | null,
): Promise<unknown> {
  const res = await c.query('SELECT runtime.work_ref_ok($1, $2) AS ok', [kind, value]);
  return res.rows[0]?.ok;
}

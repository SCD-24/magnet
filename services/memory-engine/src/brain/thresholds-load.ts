import type pg from 'pg';
import { DEFAULT_THRESHOLDS, TUNABLE } from './thresholds.js';
import type { Thresholds } from './thresholds.js';

export const isWholeNumber = (name: keyof Thresholds): boolean => name !== 'surpriseSuccessRate';

const THRESHOLDS_SQL = 'SELECT name, value FROM brain.threshold WHERE user_id = $1';

export async function loadThresholds(c: pg.PoolClient, userId: string): Promise<Thresholds> {
  const rows = (await c.query<{ name: string; value: number }>(THRESHOLDS_SQL, [userId])).rows;
  const stored = new Map(rows.map((r) => [r.name, Number(r.value)]));
  const out: Record<keyof Thresholds, number> = { ...DEFAULT_THRESHOLDS };
  for (const { name, floor, ceiling } of TUNABLE) {
    const value = stored.get(name);
    if (value === undefined || !Number.isFinite(value)) continue;
    const clamped = Math.min(ceiling, Math.max(floor, value));
    out[name] = isWholeNumber(name) ? Math.round(clamped) : clamped;
  }
  return out;
}

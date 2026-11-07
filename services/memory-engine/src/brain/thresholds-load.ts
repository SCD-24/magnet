/** A user's thresholds from brain.threshold, each clamped into its TUNABLE band. */
import type pg from 'pg';
import { DEFAULT_THRESHOLDS, TUNABLE } from './thresholds.js';
import type { Thresholds } from './thresholds.js';

/**
 * True for a tunable that counts whole things (runs, days, tasks, 1-in-N): everything except the
 * success rate. The one place integer-ness is stated; the admin lock check imports it.
 * @param name - tunable name.
 * @returns whether the stored value must be a whole number.
 */
export const isWholeNumber = (name: keyof Thresholds): boolean => name !== 'surpriseSuccessRate';

const THRESHOLDS_SQL = 'SELECT name, value FROM brain.threshold WHERE user_id = $1';

/**
 * Read the user's thresholds. A name with no row (or a non-finite value) keeps its default; a
 * stored value is clamped into [floor, ceiling] of TUNABLE, so a bad row never crosses a floor,
 * then rounded to a whole number for the tunables that count things (floor and ceiling are whole).
 * Unknown names are ignored.
 * @param c - client inside the user's transaction, as brain_writer.
 * @param userId - the user.
 * @returns one value per tunable.
 */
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

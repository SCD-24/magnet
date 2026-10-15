import { Code, ConnectError } from '@connectrpc/connect';
import type pg from 'pg';
import { notFound } from './common.js';

/** Largest valid quiet-hour minute (minutes since midnight). */
export const MAX_QUIET_MIN = 1439;
/** Smallest batch window in seconds. */
export const MIN_BATCH_SECS = 60;
/** Largest batch window in seconds. */
export const MAX_BATCH_SECS = 86400;
/** Default timezone. */
export const DEFAULT_TIMEZONE = 'UTC';
/** Default batch window in seconds. */
export const DEFAULT_BATCH_SECS = 900;

/** Notification preferences for an agent. */
export interface Prefs {
  quietStartMin?: number | undefined;
  quietEndMin?: number | undefined;
  timezone: string;
  batchWindowSecs: number;
}

const DEFAULTS: Prefs = { timezone: DEFAULT_TIMEZONE, batchWindowSecs: DEFAULT_BATCH_SECS };

function invalid(msg: string): ConnectError {
  return new ConnectError(msg, Code.InvalidArgument);
}

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function validMinute(v: number | undefined): boolean {
  return v === undefined || (Number.isInteger(v) && v >= 0 && v <= MAX_QUIET_MIN);
}

/**
 * Validate preferences, defaulting an empty timezone to UTC.
 * @param prefs - requested preferences.
 * @returns the normalized preferences.
 * @throws ConnectError InvalidArgument when out of range.
 */
export function validatePrefs(prefs: Prefs | undefined): Prefs {
  if (prefs === undefined) throw invalid('prefs is required');
  const { quietStartMin: start, quietEndMin: end, batchWindowSecs: batch } = prefs;
  if (!validMinute(start) || !validMinute(end)) throw invalid('quiet minutes must be 0..1439');
  if ((start === undefined) !== (end === undefined))
    throw invalid('quiet start and end go together');
  if (batch < MIN_BATCH_SECS || batch > MAX_BATCH_SECS)
    throw invalid('batch window must be 60..86400');
  const timezone = prefs.timezone === '' ? DEFAULT_TIMEZONE : prefs.timezone;
  if (!validTimezone(timezone)) throw invalid('invalid timezone');
  return { quietStartMin: start, quietEndMin: end, timezone, batchWindowSecs: batch };
}

interface PrefsRow {
  quiet_start_min: number | null;
  quiet_end_min: number | null;
  timezone: string;
  batch_window_secs: number;
}

async function requireOwnedAgent(c: pg.PoolClient, userId: string, agentId: string): Promise<void> {
  const res = await c.query('SELECT 1 FROM registry.agent WHERE id = $1 AND owner_id = $2', [
    agentId,
    userId,
  ]);
  if (res.rowCount === 0) throw notFound('agent');
}

/**
 * Read an owned agent's prefs (defaults when unset).
 * @param c - user-scoped client.
 * @param userId - owner.
 * @param agentId - agent.
 * @returns the prefs.
 * @throws ConnectError NotFound when the agent is not the user's.
 */
export async function getPrefs(c: pg.PoolClient, userId: string, agentId: string): Promise<Prefs> {
  await requireOwnedAgent(c, userId, agentId);
  const res = await c.query<PrefsRow>(
    `SELECT quiet_start_min, quiet_end_min, timezone, batch_window_secs
     FROM registry.agent_notification_prefs WHERE agent_id = $1`,
    [agentId],
  );
  const row = res.rows[0];
  if (row === undefined) return { ...DEFAULTS };
  return {
    ...(row.quiet_start_min === null ? {} : { quietStartMin: row.quiet_start_min }),
    ...(row.quiet_end_min === null ? {} : { quietEndMin: row.quiet_end_min }),
    timezone: row.timezone,
    batchWindowSecs: row.batch_window_secs,
  };
}

/**
 * Validate and upsert an owned agent's prefs.
 * @param c - user-scoped client.
 * @param userId - owner.
 * @param agentId - agent.
 * @param raw - requested prefs.
 * @returns the stored prefs.
 */
export async function setPrefs(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
  raw: Prefs | undefined,
): Promise<Prefs> {
  const prefs = validatePrefs(raw);
  await requireOwnedAgent(c, userId, agentId);
  await c.query(
    `INSERT INTO registry.agent_notification_prefs
       (agent_id, quiet_start_min, quiet_end_min, timezone, batch_window_secs)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (agent_id) DO UPDATE SET quiet_start_min = EXCLUDED.quiet_start_min,
       quiet_end_min = EXCLUDED.quiet_end_min, timezone = EXCLUDED.timezone,
       batch_window_secs = EXCLUDED.batch_window_secs`,
    [
      agentId,
      prefs.quietStartMin ?? null,
      prefs.quietEndMin ?? null,
      prefs.timezone,
      prefs.batchWindowSecs,
    ],
  );
  return prefs;
}

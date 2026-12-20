import { Code, ConnectError } from '@connectrpc/connect';
import { invalidArgument as invalid } from '@magnet/service-kit';
import type pg from 'pg';
import { loadAgent } from './agents.js';
import { notFound } from './common.js';

export const MAX_QUIET_MIN = 1439;
export const MIN_BATCH_SECS = 60;
export const MAX_BATCH_SECS = 86400;
export const DEFAULT_TIMEZONE = 'UTC';
export const DEFAULT_BATCH_SECS = 900;

export interface PrefsInput {
  quietStartMin?: number | undefined;
  quietEndMin?: number | undefined;
  timezone: string;
  batchWindowSecs: number;
}

export interface Prefs extends PrefsInput {
  version: number;
}

const DEFAULTS: Prefs = {
  timezone: DEFAULT_TIMEZONE,
  batchWindowSecs: DEFAULT_BATCH_SECS,
  version: 0,
};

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

export function validatePrefs(prefs: PrefsInput | undefined): PrefsInput {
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
  version: number;
}

async function requireOwnedAgent(c: pg.PoolClient, userId: string, agentId: string): Promise<void> {
  const res = await c.query('SELECT 1 FROM registry.agent WHERE id = $1 AND owner_id = $2', [
    agentId,
    userId,
  ]);
  if (res.rowCount === 0) throw notFound('agent');
}

export async function getPrefs(c: pg.PoolClient, userId: string, agentId: string): Promise<Prefs> {
  await requireOwnedAgent(c, userId, agentId);
  const res = await c.query<PrefsRow>(
    `SELECT quiet_start_min, quiet_end_min, timezone, batch_window_secs, version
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
    version: row.version,
  };
}

const UPSERT_SQL = `INSERT INTO registry.agent_notification_prefs
    (agent_id, quiet_start_min, quiet_end_min, timezone, batch_window_secs, version, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, now())
  ON CONFLICT (agent_id) DO UPDATE SET quiet_start_min = EXCLUDED.quiet_start_min,
    quiet_end_min = EXCLUDED.quiet_end_min, timezone = EXCLUDED.timezone,
    batch_window_secs = EXCLUDED.batch_window_secs, version = EXCLUDED.version,
    updated_at = now()`;

async function lockStoredVersion(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
): Promise<number> {
  const agent = await loadAgent(c, agentId, true);
  if (agent.owner_id !== userId) throw notFound('agent');
  const current = await c.query<{ version: number }>(
    'SELECT version FROM registry.agent_notification_prefs WHERE agent_id = $1 FOR UPDATE',
    [agentId],
  );
  return current.rows[0]?.version ?? 0;
}

export async function setPrefs(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
  raw: PrefsInput | undefined,
  expectedVersion?: number,
): Promise<Prefs> {
  const prefs = validatePrefs(raw);
  const stored = await lockStoredVersion(c, userId, agentId);
  if (expectedVersion !== undefined && expectedVersion !== stored)
    throw new ConnectError('version_conflict', Code.Aborted);
  const version = stored + 1;
  await c.query(UPSERT_SQL, [
    agentId,
    prefs.quietStartMin ?? null,
    prefs.quietEndMin ?? null,
    prefs.timezone,
    prefs.batchWindowSecs,
    version,
  ]);
  return { ...prefs, version };
}

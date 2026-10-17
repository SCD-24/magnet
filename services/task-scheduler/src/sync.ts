import { withUserContext } from '@magnet/db';
import { nextFireAt } from '@magnet/runtime-contracts/schedule';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { encodeTime, ulid } from 'ulid';
import { parseTriggers } from './triggers.js';
import type { DesiredTrigger } from './triggers.js';

/** Agents requested per ListTriggerSources page. */
export const SYNC_PAGE_SIZE = 200;

/** One agent's triggers as returned by the registry. */
export interface TriggerSourceLike {
  agentId: string;
  userId: string;
  definitionVersion: number;
  triggersJson: Uint8Array;
}

/** Registry client surface used by the sync. */
export interface TriggerSourcesClient {
  listTriggerSources(req: { pageSize: number; pageToken: string }): Promise<{
    sources: TriggerSourceLike[];
    nextPageToken: string;
  }>;
}

/** Dependencies of the trigger sync. */
export interface SyncDeps {
  pool: pg.Pool;
  registry: TriggerSourcesClient;
  logger: Logger;
  now?: () => Date;
  newId?: () => string;
}

/** Counts from one sync pass. */
export interface SyncResult {
  agents: number;
  replaced: number;
  unchanged: number;
  failed: number;
  deleted: number;
}

interface StoredRow {
  definition_version: number;
  kind: string;
  spec: unknown;
  goal: string | null;
}

const ULID_TIME_LEN = 10;
const ULID_RANDOM_LEN = 16;
/** Advisory-lock namespace serialising per-agent reconciles (distinct from fire.ts locks). */
const SYNC_LOCK_PREFIX = 'task-scheduler:sync:';
const LOCK_AGENT = 'SELECT pg_advisory_xact_lock(hashtext($1))';
const SELECT_AGENT_TRIGGERS =
  'SELECT definition_version, kind, spec, goal FROM scheduling."trigger" WHERE agent_id = $1';
const DELETE_AGENT_TRIGGERS = 'DELETE FROM scheduling."trigger" WHERE agent_id = $1';
const INSERT_TRIGGER = `INSERT INTO scheduling."trigger"
  (id, user_id, agent_id, definition_version, kind, spec, goal, next_fire_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;
const SELECT_STORED_AGENTS =
  'SELECT DISTINCT agent_id, user_id FROM scheduling."trigger" WHERE id < $1';
const DELETE_AGENTS_TRIGGERS =
  'DELETE FROM scheduling."trigger" WHERE agent_id = ANY($1::text[]) AND id < $2';

/** Exclusive ULID lower bound of ids minted at or after `ms`. */
function idFloor(ms: number): string {
  return encodeTime(Math.max(ms, 0), ULID_TIME_LEN) + '0'.repeat(ULID_RANDOM_LEN);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value).sort();
    const rec = value as Record<string, unknown>;
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(rec[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function key(kind: string, spec: unknown, goal: string | null): string {
  return canonical([kind, spec, goal]);
}

function isUnchanged(stored: StoredRow[], version: number, desired: DesiredTrigger[]): boolean {
  if (stored.length !== desired.length) return false;
  if (stored.some((row) => row.definition_version !== version)) return false;
  const have = stored.map((r) => key(r.kind, r.spec, r.goal)).sort();
  const want = desired.map((d) => key(d.kind, d.spec, d.goal)).sort();
  return have.every((k, i) => k === want[i]);
}

async function insertRows(
  c: pg.PoolClient,
  deps: SyncDeps,
  src: TriggerSourceLike,
  desired: DesiredTrigger[],
): Promise<void> {
  const now = (deps.now ?? (() => new Date()))();
  for (const d of desired) {
    const next = d.kind === 'schedule' ? nextFireAt(d.spec.schedule, now) : null;
    const id = (deps.newId ?? ulid)();
    const params = [id, src.userId, src.agentId, src.definitionVersion, d.kind];
    await c.query(INSERT_TRIGGER, [...params, JSON.stringify(d.spec), d.goal, next]);
  }
}

/** Reconcile one agent; returns true when rows were replaced. */
async function reconcileAgent(deps: SyncDeps, src: TriggerSourceLike): Promise<boolean> {
  const { rows: desired, warnings } = parseTriggers(src.triggersJson, src.definitionVersion);
  for (const warning of warnings) {
    deps.logger.warn({ event: 'sync.trigger_skipped', agentId: src.agentId, warning }, 'skipped');
  }
  return withUserContext(deps.pool, src.userId, async (c) => {
    await c.query(LOCK_AGENT, [`${SYNC_LOCK_PREFIX}${src.agentId}`]);
    const stored = await c.query<StoredRow>(SELECT_AGENT_TRIGGERS, [src.agentId]);
    if (isUnchanged(stored.rows, src.definitionVersion, desired)) return false;
    await c.query(DELETE_AGENT_TRIGGERS, [src.agentId]);
    await insertRows(c, deps, src, desired);
    return true;
  });
}

/** Delete rows of unseen agents minted before the pass began (later rows belong to other replicas). */
async function deleteVanished(deps: SyncDeps, seen: Set<string>, floor: string): Promise<number> {
  const stored = await deps.pool.query<{ agent_id: string; user_id: string }>(
    SELECT_STORED_AGENTS,
    [floor],
  );
  const byUser = new Map<string, string[]>();
  for (const row of stored.rows) {
    if (seen.has(row.agent_id)) continue;
    byUser.set(row.user_id, [...(byUser.get(row.user_id) ?? []), row.agent_id]);
  }
  let deleted = 0;
  for (const [userId, agentIds] of byUser) {
    deleted += await withUserContext(deps.pool, userId, async (c) => {
      const res = await c.query(DELETE_AGENTS_TRIGGERS, [agentIds, floor]);
      return res.rowCount ?? 0;
    });
  }
  return deleted;
}

async function syncPage(
  deps: SyncDeps,
  sources: TriggerSourceLike[],
  seen: Set<string>,
  result: SyncResult,
): Promise<void> {
  for (const src of sources) {
    seen.add(src.agentId);
    result.agents += 1;
    try {
      const replaced = await reconcileAgent(deps, src);
      if (replaced) result.replaced += 1;
      else result.unchanged += 1;
    } catch (error) {
      result.failed += 1;
      deps.logger.error(
        { event: 'sync.agent_failed', agentId: src.agentId, err: String(error) },
        'agent sync failed',
      );
    }
  }
}

/**
 * Sync deployed agents' triggers from the registry into scheduling."trigger".
 * A registry error aborts the pass (propagates) before anything is pruned; rows of agents
 * the registry no longer returns are deleted only after a complete, failure-free pass.
 * @param deps - pool, registry client, logger.
 * @returns counts of the pass.
 * @throws when a registry page cannot be fetched.
 */
export async function syncTriggers(deps: SyncDeps): Promise<SyncResult> {
  const result: SyncResult = { agents: 0, replaced: 0, unchanged: 0, failed: 0, deleted: 0 };
  const seen = new Set<string>();
  const floor = idFloor(Date.now());
  let pageToken = '';
  do {
    const page = await deps.registry.listTriggerSources({ pageSize: SYNC_PAGE_SIZE, pageToken });
    await syncPage(deps, page.sources, seen, result);
    pageToken = page.nextPageToken;
  } while (pageToken !== '');
  if (result.failed === 0) result.deleted = await deleteVanished(deps, seen, floor);
  deps.logger.info({ event: 'sync.done', ...result }, 'trigger sync done');
  return result;
}

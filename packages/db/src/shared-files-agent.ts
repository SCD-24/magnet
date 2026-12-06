import type pg from 'pg';
import { audit, lockUser } from './shared-files-core.js';

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** The agent is active (or has not been archived): its folder must not be released (#1430 N3). */
export class AgentNotArchivedError extends Error {
  constructor() {
    super('shared files: the agent is not archived');
    this.name = 'AgentNotArchivedError';
  }
}

const SHOULD_STOP_SQL = 'SELECT computer.agent_programs_should_stop($1::text) AS stopped';

interface Counts {
  files: number;
  released: number;
  skipped: number;
}

/** What {@link releaseAgentFolder} did. */
export interface AgentFolderRelease {
  /** Rows of `agents/<agent>/` that were deleted. */
  filesDeleted: number;
  /** Distinct object keys that now have a release row (7-day window from the database clock). */
  keysReleased: number;
  /** Distinct keys left without a release row because they are not under the user's own prefix. */
  keysSkipped: number;
}

/**
 * One statement, so the row delete and the release rows see the same snapshot.
 * - `del`: the rows of the agent's own folder (the tombstone trigger of 0059 records each path).
 * - `keys`: the distinct object keys of those rows, and whether each is under the user's own
 *   prefix without a dot segment (the test of the CHECK of 0305; a key that fails it is never
 *   inserted, because the CHECK would abort the whole delete).
 * - `released`: one release row per own key. An existing row moves forward like every other
 *   release (`delete_after` is the column default of 0306: database clock + 7 days).
 */
const RELEASE_AGENT_FOLDER_SQL = `WITH del AS (
    DELETE FROM computer.shared_file
    WHERE user_id = $1::text AND starts_with(path, $2::text)
    RETURNING object_key
  ), keys AS (
    SELECT DISTINCT object_key,
      (starts_with(object_key, 'shared/' || $1::text || '/')
        OR starts_with(object_key, $1::text || '/'))
      AND object_key !~ '(^|/)\\.{1,2}(/|$)' AS own
    FROM del
  ), released AS (
    INSERT INTO computer.shared_object_release (user_id, object_key, released_at)
    SELECT $1::text, object_key, clock_timestamp() FROM keys WHERE own
    ON CONFLICT (user_id, object_key) DO UPDATE
      SET released_at = EXCLUDED.released_at, delete_after = EXCLUDED.delete_after
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM del)::int AS files,
         (SELECT count(*) FROM released)::int AS released,
         (SELECT count(*) FROM keys WHERE NOT own)::int AS skipped`;

/**
 * Throws {@link AgentNotArchivedError} unless the agent is archived or gone. Without the user
 * lock, so it is a cheap early check; {@link releaseAgentFolder} repeats it under the lock.
 * The client must be inside a tenant transaction and act as `platform_api_files`.
 * @param client - scoped transaction client.
 * @param agentId - the agent to check.
 */
export async function requireArchived(client: pg.PoolClient, agentId: string): Promise<void> {
  const state = await client.query<{ stopped: boolean }>(SHOULD_STOP_SQL, [agentId]);
  if (state.rows[0]?.stopped !== true) throw new AgentNotArchivedError();
}

/**
 * Remove a deleted agent's own folder from the shared folder through the normal release path:
 * delete the rows under `agents/<agent>/`, record a release row for each of their object keys,
 * and append one `shared_file.agent_folder_deleted` event (user trust, counts only: the files,
 * the keys released and the keys skipped) when any row went. A skipped key (a legacy key outside
 * the user's own prefix) gets no release row, so the count is the only record of it. It runs
 * in the caller's transaction, so the rows and their releases commit or roll back together with
 * whatever else the caller does there.
 *
 * Nothing is deleted from the object store. The retention sweep (#1430) removes a released object
 * only after its 7-day window and only if no row of the user references it any more, so a
 * content-addressed object still referenced from the user's shared root stays. Rows outside the
 * agent's folder are never touched. Only this user's rows and keys are changed (row-level
 * security, the prefix test in the statement, the table CHECK). A second call finds no rows.
 *
 * The client must be inside a tenant transaction (`withUserContext`) and act as
 * `platform_api_files` (the role the shared-files rows, release rows and `shared_file.*` events
 * of the web path are written as).
 * @param client - scoped transaction client.
 * @param userId - the deleting user (the tenant).
 * @param agentId - the deleted agent.
 * @returns how many rows and keys were released.
 * @throws AgentNotArchivedError when the agent is active, read under the per-user lock inside the
 *   caller's transaction (`computer.agent_programs_should_stop`, migration 0311), so an agent that
 *   was unarchived after the caller's own check keeps its folder. Nothing is written then.
 * @throws Error for a malformed id, or any database error.
 */
export async function releaseAgentFolder(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
): Promise<AgentFolderRelease> {
  if (!ULID_RE.test(agentId)) throw new Error('shared files: agentId must be a ULID');
  await lockUser(client, userId);
  await requireArchived(client, agentId);
  const res = await client.query<Counts>(RELEASE_AGENT_FOLDER_SQL, [userId, `agents/${agentId}/`]);
  const [row] = res.rows;
  const done = {
    filesDeleted: row?.files ?? 0,
    keysReleased: row?.released ?? 0,
    keysSkipped: row?.skipped ?? 0,
  };
  if (done.filesDeleted > 0) {
    await audit(client, userId, { kind: 'user' }, 'shared_file.agent_folder_deleted', {
      agent_id: agentId,
      files: done.filesDeleted,
      keys_released: done.keysReleased,
      keys_skipped: done.keysSkipped,
    });
  }
  return done;
}

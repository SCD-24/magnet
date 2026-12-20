import type pg from 'pg';
import { audit, lockUser } from './shared-files-core.js';

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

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

export interface AgentFolderRelease {
  filesDeleted: number;
  keysReleased: number;
  keysSkipped: number;
}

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

export async function requireArchived(client: pg.PoolClient, agentId: string): Promise<void> {
  const state = await client.query<{ stopped: boolean }>(SHOULD_STOP_SQL, [agentId]);
  if (state.rows[0]?.stopped !== true) throw new AgentNotArchivedError();
}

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

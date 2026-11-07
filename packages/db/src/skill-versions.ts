import type pg from 'pg';
import { ulid } from 'ulid';

/** How a saved version came to be. */
export type SkillVersionOrigin = 'user' | 'agent_proposal' | 'rollback' | 'reset';

/** One saved version of one skill (a row of runtime.skill_version). */
export interface SkillVersion {
  id: string;
  key: string;
  version: number;
  name: string | null;
  description: string | null;
  instructions: string;
  origin: SkillVersionOrigin;
  proposalId: string | null;
  createdAt: Date;
}

/** The texts and origin of a version to append. */
export interface AppendVersionInput {
  key: string;
  name: string;
  description: string;
  instructions: string;
  origin: SkillVersionOrigin;
  proposalId?: string;
}

const COLUMNS = `id, key, version, name, description, instructions, origin,
  proposal_id AS "proposalId", created_at AS "createdAt"`;
const LIST_SQL = `SELECT ${COLUMNS} FROM runtime.skill_version
  WHERE key = $1 ORDER BY version DESC`;
const GET_SQL = `SELECT ${COLUMNS} FROM runtime.skill_version
  WHERE key = $1 AND version = $2`;
const APPEND_SQL = `INSERT INTO runtime.skill_version
  (id, user_id, key, version, name, description, instructions, origin, proposal_id)
  VALUES ($1, current_setting('app.user_id', true), $2,
  (SELECT COALESCE(MAX(version), 0) + 1 FROM runtime.skill_version WHERE key = $2),
  $3, $4, $5, $6, $7)
  RETURNING ${COLUMNS}`;

/**
 * Every saved version of one skill of the current user, newest first. RLS scopes the rows to
 * `app.user_id`.
 * @param client - a client running under the user's RLS context.
 * @param key - the skill key.
 */
export async function listVersions(client: pg.ClientBase, key: string): Promise<SkillVersion[]> {
  return (await client.query<SkillVersion>(LIST_SQL, [key])).rows;
}

/**
 * One saved version of one skill of the current user.
 * @param client - a client running under the user's RLS context.
 * @param key - the skill key.
 * @param version - the version number.
 * @returns the version, or undefined when there is none.
 */
export async function getVersion(
  client: pg.ClientBase,
  key: string,
  version: number,
): Promise<SkillVersion | undefined> {
  return (await client.query<SkillVersion>(GET_SQL, [key, version])).rows[0];
}

/**
 * Append the next version (max + 1) of one skill of the current user. The caller must already
 * hold the per-user skills lock (`skills:<userId>`) in its transaction; this helper does not
 * take it.
 * @param client - a client running under the user's RLS context, inside its transaction.
 * @param input - the version's texts and origin.
 * @returns the appended version.
 */
export async function appendVersion(
  client: pg.ClientBase,
  input: AppendVersionInput,
): Promise<SkillVersion> {
  const { key, name, description, instructions, origin, proposalId } = input;
  const params = [ulid(), key, name, description, instructions, origin, proposalId ?? null];
  const res = await client.query<SkillVersion>(APPEND_SQL, params);
  return res.rows[0] as SkillVersion;
}

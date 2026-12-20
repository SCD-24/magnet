import type pg from 'pg';
import { ulid } from 'ulid';

export type SkillVersionOrigin = 'user' | 'agent_proposal' | 'rollback' | 'reset';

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

export async function listVersions(client: pg.ClientBase, key: string): Promise<SkillVersion[]> {
  return (await client.query<SkillVersion>(LIST_SQL, [key])).rows;
}

export async function getVersion(
  client: pg.ClientBase,
  key: string,
  version: number,
): Promise<SkillVersion | undefined> {
  return (await client.query<SkillVersion>(GET_SQL, [key, version])).rows[0];
}

export async function appendVersion(
  client: pg.ClientBase,
  input: AppendVersionInput,
): Promise<SkillVersion> {
  const { key, name, description, instructions, origin, proposalId } = input;
  const params = [ulid(), key, name, description, instructions, origin, proposalId ?? null];
  const res = await client.query<SkillVersion>(APPEND_SQL, params);
  return res.rows[0] as SkillVersion;
}

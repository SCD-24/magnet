import type pg from 'pg';
import { sha256Hex } from './s3-sign.js';

export function skillBaseHash(instructions: string): string {
  return sha256Hex(instructions);
}

export type ProposalStatus = 'pending' | 'accepted' | 'rejected';

export type ProposalDecision = Exclude<ProposalStatus, 'pending'>;

export type ProposalKind = 'new' | 'update';

export interface ProposalRow {
  id: string;
  userId: string;
  agentId: string;
  taskId: string;
  key: string;
  kind: ProposalKind;
  name: string;
  description: string;
  instructions: string;
  baseHash: string | null;
  fromOutsideContent: boolean;
  status: ProposalStatus;
  createdAt: Date;
  decidedAt: Date | null;
}

export interface FileProposalArgs {
  agentId: string;
  taskId: string;
  key: string;
  kind: ProposalKind;
  name: string;
  description: string;
  instructions: string;
  baseHash: string | null;
  fromOutsideContent: boolean;
  uncountedKeys?: readonly string[];
}

export type ProposalRefusal = 'proposal_cap' | 'proposal_too_large';

export type FileProposalResult = { ok: true; id: string } | { ok: false; reason: ProposalRefusal };

const PG_RAISE_EXCEPTION = 'P0001';
const REFUSALS: readonly ProposalRefusal[] = ['proposal_cap', 'proposal_too_large'];

const COLUMNS = `id, user_id AS "userId", agent_id AS "agentId", task_id AS "taskId", key, kind,
  name, description, instructions, base_hash AS "baseHash",
  from_outside_content AS "fromOutsideContent", status, created_at AS "createdAt",
  decided_at AS "decidedAt"`;
const FILE_SQL = `SELECT runtime.file_skill_proposal($1, $2, $3, $4, $5, $6, $7, $8, $9,
  $10::text[]) AS id`;
const LIST_SQL = `SELECT ${COLUMNS} FROM runtime.skill_proposal
  WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at, id`;
const COUNT_SQL = `SELECT count(*) AS count FROM runtime.skill_proposal
  WHERE status = $1 AND NOT (key = ANY($2::text[]))`;
const GET_SQL = `SELECT ${COLUMNS} FROM runtime.skill_proposal WHERE id = $1`;
const DECIDE_SQL = `UPDATE runtime.skill_proposal SET status = $2, decided_at = now()
  WHERE id = $1 AND status = 'pending' RETURNING ${COLUMNS}`;

function refusalOf(err: unknown): ProposalRefusal | undefined {
  const { code, message } = err as { code?: string; message?: string };
  if (code !== PG_RAISE_EXCEPTION) return undefined;
  return REFUSALS.find((r) => r === message);
}

export async function fileProposal(
  client: pg.PoolClient,
  args: FileProposalArgs,
): Promise<FileProposalResult> {
  const params = [
    args.agentId,
    args.taskId,
    args.key,
    args.kind,
    args.name,
    args.description,
    args.instructions,
    args.baseHash,
    args.fromOutsideContent,
    args.uncountedKeys ?? [],
  ];
  try {
    const res = await client.query<{ id: string }>(FILE_SQL, params);
    return { ok: true, id: res.rows[0]!.id };
  } catch (err) {
    const reason = refusalOf(err);
    if (reason === undefined) throw err;
    return { ok: false, reason };
  }
}

export async function listProposals(
  client: pg.PoolClient,
  filter: { status?: ProposalStatus } = {},
): Promise<ProposalRow[]> {
  return (await client.query<ProposalRow>(LIST_SQL, [filter.status ?? null])).rows;
}

export async function countProposals(
  client: pg.PoolClient,
  status: ProposalStatus,
  excludedKeys: readonly string[] = [],
): Promise<number> {
  const res = await client.query<{ count: string }>(COUNT_SQL, [status, excludedKeys]);
  return Number(res.rows[0]!.count);
}

export async function getProposal(client: pg.PoolClient, id: string): Promise<ProposalRow | null> {
  return (await client.query<ProposalRow>(GET_SQL, [id])).rows[0] ?? null;
}

export async function decideProposal(
  client: pg.PoolClient,
  id: string,
  status: ProposalDecision,
): Promise<ProposalRow | null> {
  return (await client.query<ProposalRow>(DECIDE_SQL, [id, status])).rows[0] ?? null;
}

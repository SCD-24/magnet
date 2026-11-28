import type pg from 'pg';
import { sha256Hex } from './s3-sign.js';

/**
 * The base hash of an update proposal: sha256 hex of the skill's instructions as UTF-8, as
 * runtime.skill_proposal stores it. The agent worker files it and platform-api compares it on
 * accept, so both must call this.
 * @param instructions - the approved instructions the proposal is based on.
 */
export function skillBaseHash(instructions: string): string {
  return sha256Hex(instructions);
}

/** Lifecycle of a proposal: the user decides a pending one. */
export type ProposalStatus = 'pending' | 'accepted' | 'rejected';

/** A decision the user can take on a pending proposal. */
export type ProposalDecision = Exclude<ProposalStatus, 'pending'>;

/** Whether a proposal drafts a new skill or a change to an existing one. */
export type ProposalKind = 'new' | 'update';

/** One stored row of runtime.skill_proposal. */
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

/** What an agent drafts; the user and the id are bound by the database. */
export interface FileProposalArgs {
  agentId: string;
  taskId: string;
  key: string;
  kind: ProposalKind;
  name: string;
  description: string;
  instructions: string;
  /** sha256 hex of the approved instructions the draft is based on (kind `update`). */
  baseHash: string | null;
  fromOutsideContent: boolean;
  /**
   * Skill keys the agent cannot see now: their pending proposals are left out of the cap of a
   * filing for any other key. None by default.
   */
  uncountedKeys?: readonly string[];
}

/** The reasons runtime.file_skill_proposal refuses a filing. */
export type ProposalRefusal = 'proposal_cap' | 'proposal_too_large';

/** Outcome of {@link fileProposal}: the new id, or the refusal. */
export type FileProposalResult = { ok: true; id: string } | { ok: false; reason: ProposalRefusal };

/** SQLSTATE of a RAISE EXCEPTION without a code. */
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

/** The refusal a database error carries, or undefined for any other error. */
function refusalOf(err: unknown): ProposalRefusal | undefined {
  const { code, message } = err as { code?: string; message?: string };
  if (code !== PG_RAISE_EXCEPTION) return undefined;
  return REFUSALS.find((r) => r === message);
}

/**
 * Files a pending proposal through runtime.file_skill_proposal. The client must run under the
 * user's RLS context with the agent worker role. A refusal aborts the surrounding transaction
 * (Postgres semantics), so the caller ends or savepoints it.
 * @param client - client scoped to the user.
 * @param args - the draft.
 * @returns the new proposal id, or the refusal (per-agent pending cap, instruction size).
 */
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

/**
 * The user's proposals, oldest first.
 * @param client - client scoped to the user.
 * @param filter - `status` limits the list to that status.
 */
export async function listProposals(
  client: pg.PoolClient,
  filter: { status?: ProposalStatus } = {},
): Promise<ProposalRow[]> {
  return (await client.query<ProposalRow>(LIST_SQL, [filter.status ?? null])).rows;
}

/**
 * How many proposals of the user have a status, counted in SQL.
 * @param client - client scoped to the user.
 * @param status - the status to count.
 * @param excludedKeys - proposals for these skill keys are not counted.
 * @returns the count as a number (pg returns bigint as a string).
 */
export async function countProposals(
  client: pg.PoolClient,
  status: ProposalStatus,
  excludedKeys: readonly string[] = [],
): Promise<number> {
  const res = await client.query<{ count: string }>(COUNT_SQL, [status, excludedKeys]);
  return Number(res.rows[0]!.count);
}

/**
 * One proposal of the user.
 * @param client - client scoped to the user.
 * @param id - proposal ULID.
 * @returns the row, or null when there is none for this user.
 */
export async function getProposal(client: pg.PoolClient, id: string): Promise<ProposalRow | null> {
  return (await client.query<ProposalRow>(GET_SQL, [id])).rows[0] ?? null;
}

/**
 * Records the user's decision on a pending proposal (platform API role). It changes only status
 * and decided_at; applying an accepted proposal to the skills is the caller's job.
 * @param client - client scoped to the user.
 * @param id - proposal ULID.
 * @param status - the decision.
 * @returns the decided row, or null when the proposal is unknown or already decided.
 */
export async function decideProposal(
  client: pg.PoolClient,
  id: string,
  status: ProposalDecision,
): Promise<ProposalRow | null> {
  return (await client.query<ProposalRow>(DECIDE_SQL, [id, status])).rows[0] ?? null;
}

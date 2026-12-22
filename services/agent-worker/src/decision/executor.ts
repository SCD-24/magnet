import { DECISION_TEXT_MAX, DECISION_THREAD_MAX } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { decisionTaint } from '../activities/taint.js';

export const DECISION_TOOL_PREFIX = 'decision@';
export const DECISION_ROLE_SQL = 'SET LOCAL ROLE agent_worker_decision';
export const DECISION_FAILED_TEXT =
  'unavailable: decisions cannot be recorded now; try again later';
export const DECISION_NO_THREAD_TEXT = 'unavailable: this task has no thread';
export const DECISION_ARCHIVED_TEXT = 'unavailable: this agent or room is archived';
export const DECISION_TEXT_INVALID_TEXT = `invalid: text must be 1 to ${String(DECISION_TEXT_MAX)} characters`;
export const DECISION_TAINT_INVALID_TEXT = 'invalid: too many taint labels to store this record';
export const DECISION_LIMIT_TEXT = `limit: this thread already has ${String(DECISION_THREAD_MAX)} decision records; ask the user to delete one`;

const RECORD_ACTION = 'record';
const FIELDS: readonly string[] = ['text'];
const MAX_LABELS = 8;
const MAX_LABEL_CHARS = 32;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';

const EXISTS_SQL = 'SELECT id FROM runtime.decision_record WHERE id = $1';
const INSERT_SQL = `INSERT INTO runtime.decision_record (id, user_id, thread_id, agent_id, text, taint)
  VALUES ($1, $2, $3, $4, $5, $6::text[])`;

export interface DecisionStep {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  taskId: string;
  threadId?: string | undefined;
  taint?: readonly string[] | undefined;
  storedTaint?: readonly string[] | undefined;
  storedReadTaint?: readonly string[] | undefined;
  storedLabelsMissing?: boolean | undefined;
  labels?: { unreadable?: boolean | undefined } | undefined;
  executed?: boolean;
  logger?: { warn(obj: object, msg: string): void } | undefined;
}

export interface DecisionUse {
  toolUseId: string;
  modelName: string;
  input: unknown;
  action: string;
  requestId: string;
  newId: () => string;
}

type Json = Record<string, unknown>;
export type DecisionOutcome = { ok: true; id: string } | { ok: false; text: string };
type ToolResultBlock = {
  type: 'tool_result';
  toolUseId: string;
  content: string;
  isError: boolean;
};

export function isDecisionTool(toolRef: string): boolean {
  return toolRef.startsWith(DECISION_TOOL_PREFIX);
}

function textOf(input: Json): string | undefined {
  const text = input['text'];
  if (typeof text !== 'string' || text.trim() === '') return undefined;
  return [...text].length <= DECISION_TEXT_MAX ? text : undefined;
}

function storable(taint: readonly string[]): boolean {
  return (
    taint.length <= MAX_LABELS &&
    taint.every((l) => l.length > 0 && [...l].length <= MAX_LABEL_CHARS)
  );
}

function dbError(err: unknown): { code?: string; constraint?: string } {
  return typeof err === 'object' && err !== null
    ? (err as { code?: string; constraint?: string })
    : {};
}

function failed(step: DecisionStep, err: unknown): DecisionOutcome {
  const { code, constraint } = dbError(err);
  if (constraint === 'decision_record_thread_cap') return { ok: false, text: DECISION_LIMIT_TEXT };
  if (constraint === 'decision_record_agent_live' || constraint === 'decision_record_room_live')
    return { ok: false, text: DECISION_ARCHIVED_TEXT };
  if (code === CHECK_VIOLATION && constraint === 'decision_record_text_ck')
    return { ok: false, text: DECISION_TEXT_INVALID_TEXT };
  if (code === CHECK_VIOLATION && constraint === 'decision_record_taint_ck')
    return { ok: false, text: DECISION_TAINT_INVALID_TEXT };
  const reason = err instanceof Error ? err.name : typeof err;
  step.logger?.warn(
    { action: RECORD_ACTION, agentId: step.agentId, reason, pgCode: code },
    'decision.failed',
  );
  return { ok: false, text: DECISION_FAILED_TEXT };
}

async function write(
  c: pg.PoolClient,
  row: { id: string; step: DecisionStep; threadId: string; text: string; taint: string[] },
): Promise<void> {
  const { id, step, threadId, text, taint } = row;
  await c.query(DECISION_ROLE_SQL);
  const seen = await c.query(EXISTS_SQL, [id]);
  if ((seen.rowCount ?? 0) > 0) return;
  await c.query(INSERT_SQL, [id, step.userId, threadId, step.agentId, text, taint]);
}

function refusal(step: DecisionStep, action: string, input: Json): string | undefined {
  if (action !== RECORD_ACTION) return 'invalid: unknown decision action';
  const stray = Object.keys(input).find((k) => !FIELDS.includes(k));
  if (stray !== undefined) return `invalid: ${stray} is not a field of ${action}`;
  if (textOf(input) === undefined) return DECISION_TEXT_INVALID_TEXT;
  return step.threadId === undefined ? DECISION_NO_THREAD_TEXT : undefined;
}

export async function executeDecision(
  step: DecisionStep,
  use: Pick<DecisionUse, 'action' | 'requestId' | 'newId'>,
  input: Json,
): Promise<DecisionOutcome> {
  const refused = refusal(step, use.action, input);
  if (refused !== undefined) return { ok: false, text: refused };
  const missing = step.storedLabelsMissing === true || step.labels?.unreadable === true;
  const roundTaint = [...(step.taint ?? []), ...(step.storedReadTaint ?? [])];
  const taint = decisionTaint(step.storedTaint, roundTaint, missing);
  if (!storable(taint)) return { ok: false, text: DECISION_TAINT_INVALID_TEXT };
  const row = { threadId: step.threadId as string, text: textOf(input) as string, taint };
  const id = ULID.test(use.requestId) ? use.requestId : use.newId();
  try {
    await withUserContext(step.pool, step.userId, (c) => write(c, { id, step, ...row }));
    return { ok: true, id };
  } catch (err) {
    if (dbError(err).code === UNIQUE_VIOLATION) return { ok: true, id };
    return failed(step, err);
  }
}

export async function runDecisionCall(
  step: DecisionStep,
  use: DecisionUse,
): Promise<{ result: ToolResultBlock }> {
  const block = { type: 'tool_result' as const, toolUseId: use.toolUseId };
  const raw = typeof use.input === 'object' && use.input !== null ? use.input : {};
  const res = await executeDecision(step, use, raw as Json);
  if (!res.ok) return { result: { ...block, content: res.text, isError: true } };
  step.executed = true;
  return { result: { ...block, content: JSON.stringify({ id: res.id }), isError: false } };
}

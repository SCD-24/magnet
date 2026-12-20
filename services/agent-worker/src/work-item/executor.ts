import { WORK_ITEM_ERROR_CODES, WORK_ITEM_REFUSAL_HINTS } from '@magnet/api-contract/work-item';
import type { WorkItemErrorCode } from '@magnet/api-contract/work-item';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { VM_OUTPUT_TAINT, wrapUntrusted } from '../activities/untrusted-output.js';

export const WORK_ITEM_TOOL_PREFIX = 'work_item@';
export const WORK_ITEM_ROLE_SQL = 'SET LOCAL ROLE agent_worker_work_item';
export const WORK_ITEM_FAILED_TEXT =
  'work_item_failed: the work-item store is unavailable; try again later';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown work_item action';

export const WORK_ITEM_FUNCTIONS = {
  create: 'work_item_create',
  show: 'work_item_show',
  list: 'work_item_list',
  fact: 'work_item_fact',
  state: 'work_item_state',
  handoff: 'work_item_handoff',
  update: 'work_item_update',
} as const;
type WorkItemAction = keyof typeof WORK_ITEM_FUNCTIONS;

const FIELDS: Readonly<Record<WorkItemAction, readonly string[]>> = {
  create: ['title', 'ref'],
  show: ['item'],
  list: [],
  fact: ['item', 'claim', 'ref', 'source', 'relayed_from'],
  state: ['item', 'to', 'waiting_on', 'expect_rev'],
  handoff: ['item', 'agent', 'state', 'expect_rev'],
  update: ['item', 'ref', 'pr', 'expect_rev'],
};
const HANDLE_FIELDS: ReadonlySet<string> = new Set(['relayed_from', 'waiting_on', 'agent']);
const READS: ReadonlySet<string> = new Set(['show', 'list']);
const HANDLE = /^@?[A-Za-z0-9][A-Za-z0-9-]{1,37}[A-Za-z0-9]$/;
const RAISE_SQLSTATE = 'P0001';
const INVALID_CLASSES = ['22', '23'];
const SQLSTATE = /^[0-9A-Z]{5}$/;
const CODES: ReadonlySet<string> = new Set(WORK_ITEM_ERROR_CODES);
const ID_SUFFIX = '_agent_id';

export interface WorkItemStep {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  taskId: string;
  taint?: readonly string[] | undefined;
  executed?: boolean;
  logger?: { warn(obj: object, msg: string): void } | undefined;
}

export interface WorkItemUse {
  toolUseId: string;
  modelName: string;
  input: unknown;
  action: string;
}

type Json = Record<string, unknown>;
export type WorkItemOutcome = { ok: true; result: Json } | { ok: false; text: string };
type ToolResultBlock = {
  type: 'tool_result';
  toolUseId: string;
  content: string;
  isError: boolean;
  taint?: string[];
};

export function isWorkItemTool(toolRef: string): boolean {
  return toolRef.startsWith(WORK_ITEM_TOOL_PREFIX);
}

export function refusalText(code: WorkItemErrorCode): string {
  return `work_item_refused: ${code} (${WORK_ITEM_REFUSAL_HINTS[code]})`;
}

function refusalOf(err: unknown): WorkItemErrorCode | undefined {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code !== 'string' || !SQLSTATE.test(code)) return undefined;
  if (code === RAISE_SQLSTATE) {
    return typeof message === 'string' && CODES.has(message)
      ? (message as WorkItemErrorCode)
      : undefined;
  }
  return INVALID_CLASSES.some((cls) => code.startsWith(cls)) ? 'work_item_invalid' : undefined;
}

function failed(step: WorkItemStep, action: string, err: unknown): WorkItemOutcome {
  const refusal = refusalOf(err);
  if (refusal !== undefined) return { ok: false, text: refusalText(refusal) };
  const reason = err instanceof Error ? err.name : typeof err;
  const pgCode = (err as { code?: unknown } | null)?.code;
  step.logger?.warn({ action, agentId: step.agentId, reason, pgCode }, 'work_item.failed');
  return { ok: false, text: WORK_ITEM_FAILED_TEXT };
}

function normalHandle(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !HANDLE.test(raw)) return undefined;
  return (raw.startsWith('@') ? raw : `@${raw}`).toLowerCase();
}

function strayField(action: WorkItemAction, input: Json): string | undefined {
  return Object.keys(input).find((k) => !FIELDS[action].includes(k));
}

async function agentOf(c: pg.PoolClient, handle: string): Promise<string | undefined> {
  const res = await c.query<{ id: string | null }>(
    'SELECT registry.work_item_agent_by_handle($1) AS id',
    [handle],
  );
  return res.rows[0]?.id ?? undefined;
}

async function argsOf(c: pg.PoolClient, input: Json): Promise<Json | undefined> {
  const args: Json = {};
  for (const [key, value] of Object.entries(input)) {
    if (!HANDLE_FIELDS.has(key)) {
      args[key] = value;
      continue;
    }
    const handle = normalHandle(value);
    const id = handle === undefined ? undefined : await agentOf(c, handle);
    if (id === undefined) return undefined;
    args[key] = id;
  }
  return args;
}

function agentIds(value: unknown, out: Set<string>): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => agentIds(v, out));
  else if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      if (k.endsWith(ID_SUFFIX) && typeof v === 'string') out.add(v);
      else agentIds(v, out);
    }
  }
  return out;
}

function withHandles(value: unknown, handles: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) return value.map((v) => withHandles(v, handles));
  if (typeof value !== 'object' || value === null) return value;
  const out: Json = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = withHandles(v, handles);
    const handle = k.endsWith(ID_SUFFIX) && typeof v === 'string' ? handles.get(v) : undefined;
    if (handle !== undefined) out[`${k.slice(0, -ID_SUFFIX.length)}_agent_handle`] = handle;
  }
  return out;
}

async function named(c: pg.PoolClient, result: Json): Promise<Json> {
  const ids = [...agentIds(result, new Set())];
  if (ids.length === 0) return result;
  const res = await c.query<{ agent_id: string; handle: string }>(
    'SELECT agent_id, handle FROM registry.work_item_agent_handles($1::text[])',
    [ids],
  );
  const handles = new Map(res.rows.map((r) => [r.agent_id, r.handle]));
  return withHandles(result, handles) as Json;
}

async function callFunction(
  c: pg.PoolClient,
  call: { step: WorkItemStep; name: WorkItemAction; input: Json; tainted: boolean },
): Promise<WorkItemOutcome> {
  await c.query(WORK_ITEM_ROLE_SQL);
  const args = await argsOf(c, call.input);
  if (args === undefined) return { ok: false, text: refusalText('work_item_agent_unknown') };
  const res = await c.query<{ result: Json }>(
    `SELECT runtime.${WORK_ITEM_FUNCTIONS[call.name]}($1, $2::jsonb, $3) AS result`,
    [call.step.taskId, JSON.stringify(args), call.tainted],
  );
  return { ok: true, result: await named(c, res.rows[0]?.result ?? {}) };
}

export async function executeWorkItem(
  step: WorkItemStep,
  action: string,
  input: Json,
): Promise<WorkItemOutcome> {
  if (!Object.hasOwn(WORK_ITEM_FUNCTIONS, action)) return { ok: false, text: UNKNOWN_ACTION_TEXT };
  const name = action as WorkItemAction;
  const stray = strayField(name, input);
  if (stray !== undefined)
    return { ok: false, text: `invalid: ${stray} is not a field of ${action}` };
  const tainted = (step.taint ?? []).length > 0;
  try {
    return await withUserContext(step.pool, step.userId, (c) =>
      callFunction(c, { step, name, input, tainted }),
    );
  } catch (err) {
    return failed(step, action, err);
  }
}

function isTainted(result: Json): boolean {
  const item = result['item'];
  const nested = typeof item === 'object' && item !== null && 'tainted' in item && item.tainted;
  return result['tainted'] === true || nested === true;
}

export async function runWorkItemCall(
  step: WorkItemStep,
  use: WorkItemUse,
): Promise<{ result: ToolResultBlock }> {
  const block = { type: 'tool_result' as const, toolUseId: use.toolUseId };
  const raw = typeof use.input === 'object' && use.input !== null ? use.input : {};
  const res = await executeWorkItem(step, use.action, raw as Json);
  if (!res.ok) return { result: { ...block, content: res.text, isError: true } };
  const read = READS.has(use.action);
  if (!read) step.executed = true;
  const content = wrapUntrusted(use.modelName, JSON.stringify(res.result));
  const taint = read || isTainted(res.result) ? { taint: [VM_OUTPUT_TAINT] } : {};
  return { result: { ...block, content, isError: false, ...taint } };
}

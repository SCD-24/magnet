/**
 * Worker-side execution of the `work_item` tool (ADR 0003). The Guard only decides (work_item@ on
 * internal:work_item is worker-executed); after an ALLOW the worker runs the action here through
 * the work-item functions of schema `runtime`, as `agent_worker_work_item` in the user's
 * row-level-security transaction. The functions derive the caller (user, agent, lead or sub-agent)
 * from the task id: the worker passes only the task, the args and the taint flag.
 *
 * Taint: the flag is the worker's own value, `step.taint` (the Guard labels of the round, kept by
 * the worker). No field of the model's input can set, clear or name it: the input is checked
 * against a fixed list of fields per action before anything is sent.
 */
import { WORK_ITEM_ERROR_CODES, WORK_ITEM_REFUSAL_HINTS } from '@magnet/api-contract/work-item';
import type { WorkItemErrorCode } from '@magnet/api-contract/work-item';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { VM_OUTPUT_TAINT, wrapUntrusted } from '../activities/untrusted-output.js';

/** Tool ref prefix of the first-party `work_item` tool. */
export const WORK_ITEM_TOOL_PREFIX = 'work_item@';
/** The only role granted to run the work-item functions for the worker; transaction-local. */
export const WORK_ITEM_ROLE_SQL = 'SET LOCAL ROLE agent_worker_work_item';
/** Tool error when the store failed; nothing was changed. */
export const WORK_ITEM_FAILED_TEXT =
  'work_item_failed: the work-item store is unavailable; try again later';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown work_item action';

/** The function each action runs: a fixed map, never taken from model input. */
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

/** The input fields each action takes; any other field is refused, whoever sends it. */
const FIELDS: Readonly<Record<WorkItemAction, readonly string[]>> = {
  create: ['title', 'ref'],
  show: ['item'],
  list: [],
  fact: ['item', 'claim', 'ref', 'source', 'relayed_from'],
  state: ['item', 'to', 'waiting_on', 'expect_rev'],
  handoff: ['item', 'agent', 'state', 'expect_rev'],
  update: ['item', 'ref', 'pr', 'expect_rev'],
};
/** Input fields that name an agent by handle; the store gets its id instead. */
const HANDLE_FIELDS: ReadonlySet<string> = new Set(['relayed_from', 'waiting_on', 'agent']);
/** Actions that only read. */
const READS: ReadonlySet<string> = new Set(['show', 'list']);
const HANDLE = /^@?[A-Za-z0-9][A-Za-z0-9-]{1,37}[A-Za-z0-9]$/;
/** SQLSTATE of a RAISE EXCEPTION without an ERRCODE: the work-item functions' refusals. */
const RAISE_SQLSTATE = 'P0001';
/** SQLSTATE classes of a value the store cannot hold: data exception, integrity violation. */
const INVALID_CLASSES = ['22', '23'];
const SQLSTATE = /^[0-9A-Z]{5}$/;
const CODES: ReadonlySet<string> = new Set(WORK_ITEM_ERROR_CODES);
const ID_SUFFIX = '_agent_id';

/** What a work_item call needs from the step. */
export interface WorkItemStep {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  /** The calling runtime task: the functions derive the caller from it. */
  taskId: string;
  /** Guard taint labels of the round: the worker's own value; any marks what the call writes. */
  taint?: readonly string[] | undefined;
  /** Set once a work_item write is committed: the step must not re-run the model and write again. */
  executed?: boolean;
  logger?: { warn(obj: object, msg: string): void } | undefined;
}

/** A work_item tool use: the call and the tool's action. */
export interface WorkItemUse {
  toolUseId: string;
  modelName: string;
  input: unknown;
  action: string;
}

type Json = Record<string, unknown>;
/** A function result (its jsonb) or a tool error text. */
export type WorkItemOutcome = { ok: true; result: Json } | { ok: false; text: string };
type ToolResultBlock = {
  type: 'tool_result';
  toolUseId: string;
  content: string;
  isError: boolean;
  taint?: string[];
};

/** True for a tool ref of the `work_item` tool. */
export function isWorkItemTool(toolRef: string): boolean {
  return toolRef.startsWith(WORK_ITEM_TOOL_PREFIX);
}

/** The refusal text of a store code: `work_item_refused: <code> (<hint>)`. */
export function refusalText(code: WorkItemErrorCode): string {
  return `work_item_refused: ${code} (${WORK_ITEM_REFUSAL_HINTS[code]})`;
}

/** The refusal a database error stands for, if any; undefined means the store is unavailable. */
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

/** The tool error of a failed call: a store refusal, else WORK_ITEM_FAILED_TEXT (logged, no values). */
function failed(step: WorkItemStep, action: string, err: unknown): WorkItemOutcome {
  const refusal = refusalOf(err);
  if (refusal !== undefined) return { ok: false, text: refusalText(refusal) };
  const reason = err instanceof Error ? err.name : typeof err;
  const pgCode = (err as { code?: unknown } | null)?.code;
  step.logger?.warn({ action, agentId: step.agentId, reason, pgCode }, 'work_item.failed');
  return { ok: false, text: WORK_ITEM_FAILED_TEXT };
}

/** The handle as the registry stores it: lowercase with its `@`; undefined when it is not one. */
function normalHandle(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !HANDLE.test(raw)) return undefined;
  return (raw.startsWith('@') ? raw : `@${raw}`).toLowerCase();
}

/** The first input field the action does not take, if any. */
function strayField(action: WorkItemAction, input: Json): string | undefined {
  return Object.keys(input).find((k) => !FIELDS[action].includes(k));
}

/** The id the registry holds for a handle of the user, or undefined for none. */
async function agentOf(c: pg.PoolClient, handle: string): Promise<string | undefined> {
  const res = await c.query<{ id: string | null }>(
    'SELECT registry.work_item_agent_by_handle($1) AS id',
    [handle],
  );
  return res.rows[0]?.id ?? undefined;
}

/**
 * The function args: the input with each handle field replaced by the agent's id. Undefined when a
 * handle names no live agent of the user.
 */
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

/** Every agent id a result names, in a field that ends in `_agent_id`. */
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

/** A copy of a result with a `<name>_agent_handle` beside each `<name>_agent_id` that has one. */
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

/** The result with the handles of the agents it names, so the model reads what it writes. */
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

/** One call, inside the user transaction: role, handles to ids, the function, ids to handles. */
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

/**
 * Run one ALLOWed work_item action through its function. Never throws: a refusal of the store comes
 * back as `work_item_refused: <code> (<hint>)`, any other failure (after rollback) as
 * WORK_ITEM_FAILED_TEXT. The taint flag is `step.taint`, never a field of the input.
 * @param step - pool, user, agent, task and taint of the step.
 * @param action - the tool's action.
 * @param input - the model input, already validated against the seeded schema.
 * @returns the function's result (agents named by handle too) or a tool error text.
 */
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

/** True when the result, or the `item` it nests, is marked tainted. */
function isTainted(result: Json): boolean {
  const item = result['item'];
  const nested = typeof item === 'object' && item !== null && 'tainted' in item && item.tainted;
  return result['tainted'] === true || nested === true;
}

/**
 * Run an ALLOWed work_item tool use and shape its tool result. Item text is written by agents and
 * can hold web content, so every result is wrapped as untrusted. A `show` and a `list` carry the
 * `web` taint always (as the Guard labels them, as a plan or room read does); a write carries it
 * when the item it returns is tainted. A committed write marks the step executed.
 * @param step - pool, user, agent, task, taint and logger of the step.
 * @param use - the tool use id, model name, validated input and the tool's action.
 * @returns a tool_result block: the wrapped result as JSON, or an error.
 */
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

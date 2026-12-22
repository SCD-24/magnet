import { ROOMS_READ_DEFAULT_LIMIT, ROOMS_READ_MAX_LIMIT } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { mergeOrigins, originField, originFieldSchema } from '@magnet/runtime-contracts';
import type { ModelBlock, OriginEntry } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { DEFAULT_ROOM_POST_MAX_PER_TASK } from '../config.js';
import { VM_OUTPUT_TAINT, wrapUntrusted } from '../activities/untrusted-output.js';
import { buildPage, fitPage, ROOMS_READ_FETCH_ROWS } from './page.js';
import type { TurnRow } from './page.js';
import { postToRoom } from './post.js';
import type { RoomPostScope } from './post.js';
import { ROOMS_NOT_FOUND_TEXT, ROOMS_ROLE_SQL, roomsQueries, ULID } from './queries.js';

export { ROOMS_NOT_FOUND_TEXT };

export const ROOMS_TOOL_PREFIX = 'rooms@';
export const ROOMS_FAILED_TEXT = 'rooms_failed: the rooms are unavailable; try again later';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown rooms action';
const BAD_LIMIT_TEXT = `invalid: limit must be an integer from 1 to ${ROOMS_READ_MAX_LIMIT}`;
const BAD_BEFORE_TEXT = 'invalid: before must be the id of a message in this room';

export interface RoomsCall {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  action: string;
  input: Record<string, unknown>;
  post?: RoomPostScope;
  logger?: { warn(obj: object, msg: string): void };
}

export type RoomsOutcome =
  { ok: true; result: unknown; origin?: OriginEntry[] } | { ok: false; text: string };

export function isRoomsTool(toolRef: string): boolean {
  return toolRef.startsWith(ROOMS_TOOL_PREFIX);
}

const refused = (text: string): RoomsOutcome => ({ ok: false, text });

async function list(c: pg.PoolClient, call: RoomsCall): Promise<RoomsOutcome> {
  const rooms = await roomsQueries.listRooms(c, call.userId, call.agentId);
  return { ok: true, result: { rooms } };
}

function limitOf(input: Record<string, unknown>): number | undefined {
  const raw = input['limit'] ?? ROOMS_READ_DEFAULT_LIMIT;
  const ok =
    Number.isInteger(raw) && (raw as number) >= 1 && (raw as number) <= ROOMS_READ_MAX_LIMIT;
  return ok ? (raw as number) : undefined;
}

async function readTurns(
  c: pg.PoolClient,
  roomId: string,
  before: string | undefined,
  limit: number,
): Promise<TurnRow[] | undefined> {
  if (before === undefined) return roomsQueries.latestTurns(c, roomId, limit + 1);
  if (!(await roomsQueries.hasTurn(c, roomId, before))) return undefined;
  return roomsQueries.turnsBefore(c, { roomId, before, limit: limit + 1 });
}

async function read(c: pg.PoolClient, call: RoomsCall): Promise<RoomsOutcome> {
  const { input } = call;
  const roomId = typeof input['room_id'] === 'string' ? input['room_id'] : '';
  const before = typeof input['before'] === 'string' ? input['before'] : undefined;
  const limit = limitOf(input);
  if (limit === undefined) return refused(BAD_LIMIT_TEXT);
  if (!ULID.test(roomId) || !(await roomsQueries.isMember(c, call.userId, call.agentId, roomId))) {
    return refused(ROOMS_NOT_FOUND_TEXT);
  }
  if (before !== undefined && !ULID.test(before)) return refused(BAD_BEFORE_TEXT);
  const rows = await readTurns(c, roomId, before, limit);
  if (rows === undefined) return refused(BAD_BEFORE_TEXT);
  const { kept, older } = fitPage(rows.slice(0, ROOMS_READ_FETCH_ROWS), limit);
  const handles = await roomsQueries.authorHandles(c, kept);
  const origin = mergeOrigins(...kept.map((row) => originFieldSchema.parse(row.origin)));
  return { ok: true, result: buildPage(kept, older, handles), ...originField(origin) };
}

type Handler = (c: pg.PoolClient, call: RoomsCall) => Promise<RoomsOutcome>;
const HANDLERS: Record<string, Handler> = { list, read, post: postToRoom };

function failed(call: RoomsCall, err: unknown): RoomsOutcome {
  const reason = err instanceof Error ? err.name : typeof err;
  const pgCode = (err as { code?: unknown } | null)?.code;
  call.logger?.warn({ action: call.action, agentId: call.agentId, reason, pgCode }, 'rooms.failed');
  return refused(ROOMS_FAILED_TEXT);
}

export async function executeRooms(call: RoomsCall): Promise<RoomsOutcome> {
  const handler = Object.hasOwn(HANDLERS, call.action) ? HANDLERS[call.action] : undefined;
  if (handler === undefined) return refused(UNKNOWN_ACTION_TEXT);
  try {
    return await withUserContext(call.pool, call.userId, async (c) => {
      await c.query(ROOMS_ROLE_SQL);
      return handler(c, call);
    });
  } catch (err) {
    return failed(call, err);
  }
}

export interface RoomsScope {
  threadId?: string;
  roomPostMaxPerTask?: number | undefined;
  origin?: readonly OriginEntry[];
}

export interface RoomsStep extends RoomsScope {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  taskId: string;
  taint?: readonly string[];
  storedTaint?: readonly string[];
  taintComplete?: boolean;
  executed?: boolean;
  logger?: { warn(obj: object, msg: string): void } | undefined;
}

export interface RoomsUse {
  toolUseId: string;
  modelName: string;
  input: unknown;
  action: string;
  requestId: string;
}

function postScope(step: RoomsStep, use: RoomsUse): { post?: RoomPostScope } {
  if (step.threadId === undefined) return {};
  const { taskId, threadId, origin = [], taintComplete = false } = step;
  const storedTaint = [...new Set([...(step.storedTaint ?? []), ...(step.taint ?? [])])];
  const maxPerTask = step.roomPostMaxPerTask ?? DEFAULT_ROOM_POST_MAX_PER_TASK;
  const { requestId } = use;
  return { post: { taskId, threadId, requestId, storedTaint, taintComplete, origin, maxPerTask } };
}

export async function runRoomsCall(
  step: RoomsStep,
  use: RoomsUse,
): Promise<{ result: Extract<ModelBlock, { type: 'tool_result' }> }> {
  const input = typeof use.input === 'object' && use.input !== null ? use.input : {};
  const res = await executeRooms({
    ...{ pool: step.pool, userId: step.userId, agentId: step.agentId, action: use.action },
    input: input as Record<string, unknown>,
    ...postScope(step, use),
    ...(step.logger === undefined ? {} : { logger: step.logger }),
  });
  const block = { type: 'tool_result' as const, toolUseId: use.toolUseId };
  if (!res.ok) return { result: { ...block, content: res.text, isError: true } };
  if (use.action === 'post') step.executed = true;
  const content = wrapUntrusted(use.modelName, JSON.stringify(res.result));
  const taint = use.action === 'read' ? { taint: [VM_OUTPUT_TAINT] } : {};
  return { result: { ...block, content, isError: false, ...taint, ...originField(res.origin) } };
}

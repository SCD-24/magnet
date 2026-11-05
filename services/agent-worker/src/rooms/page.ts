/**
 * Shaping of one `rooms.read` page: byte caps, oversized-turn truncation, authors. Pure, so the
 * caps are testable without a database.
 */
import { ROOMS_READ_MAX_LIMIT } from '@magnet/api-contract';

/** Most bytes of the serialised messages one page holds; keeps the wrapped result under its cap. */
export const ROOMS_PAGE_MAX_BYTES = 6000;
/** Most bytes of one message's text; a longer message is cut and marked. */
export const ROOMS_TURN_MAX_BYTES = 1500;
/** Appended to a message whose text was cut. */
export const ROOMS_TURN_TRUNCATED_MARK = '\n[message truncated]';
/** Author length assumed when sizing a page, before handles are resolved. */
export const ROOMS_AUTHOR_BUDGET_CHARS = 64;
/** Author of a human turn. */
export const ROOMS_USER_AUTHOR = 'user';
/** Author of an agent turn that has no agent id. */
export const ROOMS_UNKNOWN_AUTHOR = 'unknown';
/** Most rows one read fetches: a full page plus one to learn whether older turns exist. */
export const ROOMS_READ_FETCH_ROWS = ROOMS_READ_MAX_LIMIT + 1;

/** One history.interaction_turn row of a room. */
export interface TurnRow {
  id: string;
  agent_id: string | null;
  role: string;
  content: string;
  created_at: Date;
  /** Stored provenance; never shown to the model. Absent in a row selected without it. */
  origin?: unknown;
}

/** One message as the model sees it. */
export interface RoomMessage {
  id: string;
  author: string;
  role: string;
  created_at: string;
  text: string;
}

/** A page of messages, oldest first, with the cursor for the page before it. */
export interface RoomPage {
  messages: RoomMessage[];
  before?: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Bytes of a JSON value after wrapUntrusted escapes `&`, `<` and `>`. */
function wireBytes(value: unknown): number {
  const escaped = JSON.stringify(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  return encoder.encode(escaped).length;
}

/**
 * Cut text to a byte budget on a character boundary and mark the cut.
 * @param text - message text.
 * @param maxBytes - most UTF-8 bytes to keep.
 * @returns the text, or its head plus the truncation marker.
 */
export function truncateTurn(text: string, maxBytes: number = ROOMS_TURN_MAX_BYTES): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  const head = decoder.decode(bytes.slice(0, maxBytes)).replace(/�+$/, '');
  return head + ROOMS_TURN_TRUNCATED_MARK;
}

/** A message with a placeholder author, for sizing. */
function sized(row: TurnRow): RoomMessage {
  return toMessage(row, 'x'.repeat(ROOMS_AUTHOR_BUDGET_CHARS));
}

function toMessage(row: TurnRow, author: string): RoomMessage {
  return {
    id: row.id,
    author,
    role: row.role,
    created_at: row.created_at.toISOString(),
    text: truncateTurn(row.content),
  };
}

/**
 * The newest rows that fit a page by count and bytes. The newest row is always kept.
 * @param rows - turns, newest first (one more than `limit` when older turns exist).
 * @param limit - most messages on the page.
 * @returns the rows of the page, newest first, and whether older turns remain.
 */
export function fitPage(rows: TurnRow[], limit: number): { kept: TurnRow[]; older: boolean } {
  const kept: TurnRow[] = [];
  let bytes = 0;
  for (const row of rows.slice(0, limit)) {
    bytes += wireBytes(sized(row));
    if (kept.length > 0 && bytes > ROOMS_PAGE_MAX_BYTES) break;
    kept.push(row);
  }
  return { kept, older: rows.length > kept.length };
}

/** Who wrote a turn: the user, the agent's handle, or a stable fallback. */
export function authorOf(row: TurnRow, handles: ReadonlyMap<string, string>): string {
  if (row.role !== 'agent') return ROOMS_USER_AUTHOR;
  if (row.agent_id === null) return ROOMS_UNKNOWN_AUTHOR;
  const handle = handles.get(row.agent_id)?.replace(/^@+/, '') ?? '';
  return handle === '' ? `agent:${row.agent_id}` : `@${handle}`;
}

/**
 * Build the page the model receives.
 * @param kept - the rows that fit, newest first.
 * @param older - whether older turns remain.
 * @param handles - agent id to handle for the kept agent turns.
 * @returns messages oldest first, and the cursor when older turns remain.
 */
export function buildPage(
  kept: TurnRow[],
  older: boolean,
  handles: ReadonlyMap<string, string>,
): RoomPage {
  const messages = kept.map((row) => toMessage(row, authorOf(row, handles))).reverse();
  const oldest = kept.at(-1);
  return older && oldest !== undefined ? { messages, before: oldest.id } : { messages };
}

import { ROOMS_READ_MAX_LIMIT } from '@magnet/api-contract';
import { escapeMarkup } from '@magnet/runtime-contracts';

export const ROOMS_PAGE_MAX_BYTES = 6000;
export const ROOMS_TURN_MAX_BYTES = 1500;
export const ROOMS_TURN_TRUNCATED_MARK = '\n[message truncated]';
export const ROOMS_AUTHOR_BUDGET_CHARS = 64;
export const ROOMS_USER_AUTHOR = 'user';
export const ROOMS_UNKNOWN_AUTHOR = 'unknown';
export const ROOMS_READ_FETCH_ROWS = ROOMS_READ_MAX_LIMIT + 1;

export interface TurnRow {
  id: string;
  agent_id: string | null;
  role: string;
  content: string;
  created_at: Date;
  origin?: unknown;
}

export interface RoomMessage {
  id: string;
  author: string;
  role: string;
  created_at: string;
  text: string;
}

export interface RoomPage {
  messages: RoomMessage[];
  before?: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function wireBytes(value: unknown): number {
  return encoder.encode(escapeMarkup(JSON.stringify(value))).length;
}

export function truncateTurn(text: string, maxBytes: number = ROOMS_TURN_MAX_BYTES): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  const head = decoder.decode(bytes.slice(0, maxBytes)).replace(/�+$/, '');
  return head + ROOMS_TURN_TRUNCATED_MARK;
}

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

export function authorOf(row: TurnRow, handles: ReadonlyMap<string, string>): string {
  if (row.role !== 'agent') return ROOMS_USER_AUTHOR;
  if (row.agent_id === null) return ROOMS_UNKNOWN_AUTHOR;
  const handle = handles.get(row.agent_id)?.replace(/^@+/, '') ?? '';
  return handle === '' ? `agent:${row.agent_id}` : `@${handle}`;
}

export function buildPage(
  kept: TurnRow[],
  older: boolean,
  handles: ReadonlyMap<string, string>,
): RoomPage {
  const messages = kept.map((row) => toMessage(row, authorOf(row, handles))).reverse();
  const oldest = kept.at(-1);
  return older && oldest !== undefined ? { messages, before: oldest.id } : { messages };
}

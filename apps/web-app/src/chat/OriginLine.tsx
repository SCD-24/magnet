import type { ApprovalOrigin } from '../api';
import { formatRelative } from './relativeTime';

const NOT_RECORDED_TEXT = 'The source of this content is not recorded.';
const MAX_HOSTS_SHOWN = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

const UNSAFE_CHARS = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;

/** Origin is untrusted: control and bidi characters must not reorder the text around it. */
function clean(text: string): string {
  return text.replace(UNSAFE_CHARS, '').trim();
}

function readEntry(raw: unknown): ApprovalOrigin | null {
  const host = isRecord(raw) && typeof raw.host === 'string' ? clean(raw.host) : '';
  if (!isRecord(raw) || host === '') return null;
  const entry: ApprovalOrigin = { host };
  if (typeof raw.firstSeen === 'string') entry.firstSeen = raw.firstSeen;
  const via = typeof raw.via === 'string' ? clean(raw.via) : '';
  if (via !== '') entry.via = via;
  return entry;
}

/**
 * Reads the worker-supplied origin defensively, stripping control and bidi characters; it is
 * display data and nothing branches on it.
 * @param raw - the origin field of an approval, of unchecked shape.
 * @returns the readable entries; an empty list for none; null when unknown or unreadable.
 */
export function readOrigin(raw: unknown): ApprovalOrigin[] | null {
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0) return [];
  const entries = raw.map(readEntry).filter((entry): entry is ApprovalOrigin => entry !== null);
  return entries.length > 0 ? entries : null;
}

function hostList(entries: ApprovalOrigin[]): string {
  const hosts = [...new Set(entries.map((entry) => entry.host))];
  const shown = hosts.slice(0, MAX_HOSTS_SHOWN).join(', ');
  const more = hosts.length - MAX_HOSTS_SHOWN;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

function singleOrigin({ host, firstSeen, via }: ApprovalOrigin, now: number): string {
  const read = firstSeen ? formatRelative(firstSeen, now) : null;
  const parts = [`based on content from ${host}`];
  if (read) parts.push(`read ${read}`);
  if (via) parts.push(`relayed by ${via}`);
  return parts.join(', ');
}

/**
 * The origin as one sentence, for a known, non-empty origin.
 * @param entries - readable entries.
 * @param now - current time in ms.
 * @returns the sentence.
 */
export function originText(entries: ApprovalOrigin[], now: number): string {
  if (entries.length === 1) return singleOrigin(entries[0], now);
  return `based on content from ${hostList(entries)}`;
}

/** Props of OriginLine. */
export interface OriginLineProps {
  origin: unknown;
  now: number;
  /** Whether an unknown origin says so; known and empty ones never do. */
  sayUnknown: boolean;
}

/**
 * Where the content behind an action came from, as plain text.
 * @param props - the raw origin, current time and whether to report an unknown source.
 * @returns the line, or nothing.
 */
export function OriginLine({ origin, now, sayUnknown }: OriginLineProps) {
  const entries = readOrigin(origin);
  if (entries === null) {
    return sayUnknown ? <p className="approval-row approval-origin">{NOT_RECORDED_TEXT}</p> : null;
  }
  if (entries.length === 0) return null;
  return <p className="approval-row approval-origin">{originText(entries, now)}</p>;
}

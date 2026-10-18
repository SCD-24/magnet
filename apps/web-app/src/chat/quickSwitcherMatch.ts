import type { Room } from '@magnet/api-contract';
import type { Agent } from '../api';
import { formatHandle } from './handle';
import type { WorkingStatus } from './WorkingStatus';

/** Agent as the quick switcher sees it: the API agent plus an optional title. */
export type SwitcherAgent = Agent & { title?: string | null };

/** A [start, end) character range of displayed text to highlight. */
export type MatchRange = [number, number];

/** Which section a result belongs to. */
export type SectionKey = 'agents' | 'rooms' | 'hidden';

/** Section labels, in display order. */
export const SECTION_LABELS: Readonly<Record<SectionKey, string>> = {
  agents: 'AGENTS',
  rooms: 'ROOMS',
  hidden: 'HIDDEN',
};

/** One agent or room row. */
export interface SwitcherItem {
  kind: 'agent' | 'room';
  id: string;
  /** Displayed name: the @handle or the room name. */
  name: string;
  title: string;
  agent?: SwitcherAgent;
  unread: boolean;
  working?: WorkingStatus;
  /** The selected agent or room; renders a 'Current' tag. */
  current: boolean;
  hidden: boolean;
  archived: boolean;
  nameRanges: MatchRange[];
  titleRanges: MatchRange[];
}

/** A labelled group of rows. */
export interface SwitcherSection {
  key: SectionKey;
  label: string;
  items: SwitcherItem[];
}

/** The always-last 'New agent' row. */
export interface NewAgentRow {
  /** The query text when nothing matched, else undefined. */
  query: string | undefined;
}

/** Result of {@link matchQuickSwitcher}. */
export interface SwitcherResult {
  sections: SwitcherSection[];
  newAgent: NewAgentRow;
  /** Number of agent and room rows (excluding the New agent row). */
  count: number;
}

/** Inputs of {@link matchQuickSwitcher}. */
export interface MatchInput {
  agents: readonly SwitcherAgent[];
  rooms: readonly Room[];
  unreadIds: ReadonlySet<string>;
  hiddenIds: ReadonlySet<string>;
  workingStatuses: Readonly<Record<string, WorkingStatus>>;
  /** Recently opened ids, most recent first. */
  recents: readonly string[];
  currentId: string;
  query: string;
}

interface TextMatch {
  ranges: MatchRange[];
  /** True when a match starts a word. */
  prefix: boolean;
}

const isWordChar = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char);

/** Finds every occurrence of the (lower-case) needle; null when there is none. */
function matchText(text: string, needle: string): TextMatch | null {
  const hay = text.toLowerCase();
  const ranges: MatchRange[] = [];
  let prefix = false;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
    ranges.push([at, at + needle.length]);
    if (!isWordChar(text[at - 1])) prefix = true;
  }
  return ranges.length > 0 ? { ranges, prefix } : null;
}

const NAME_SUBSTRING = 2;
const TITLE_SUBSTRING = 3;

/** Lower is better: name word-prefix, title word-prefix, name substring, title substring. */
function scoreOf(name: TextMatch | null, title: TextMatch | null): number {
  if (name?.prefix) return 0;
  if (title?.prefix) return 1;
  return name ? NAME_SUBSTRING : TITLE_SUBSTRING;
}

interface Ranked {
  item: SwitcherItem;
  score: number;
}

type Flags = Pick<MatchInput, 'unreadIds' | 'hiddenIds' | 'workingStatuses' | 'currentId'>;

function agentItem(agent: SwitcherAgent, flags: Flags): SwitcherItem {
  const id = agent.id;
  return {
    kind: 'agent',
    id,
    name: formatHandle(agent.handle),
    title: agent.title ?? '',
    agent,
    unread: flags.unreadIds.has(id),
    working: flags.workingStatuses[id],
    current: id === flags.currentId,
    hidden: flags.hiddenIds.has(id),
    archived: false,
    nameRanges: [],
    titleRanges: [],
  };
}

function roomItem(room: Room, flags: Flags): SwitcherItem {
  return {
    kind: 'room',
    id: room.id,
    name: room.title,
    title: '',
    unread: flags.unreadIds.has(room.id),
    current: room.id === flags.currentId,
    hidden: false,
    archived: room.archived_at !== null,
    nameRanges: [],
    titleRanges: [],
  };
}

function baseItems(input: MatchInput): SwitcherItem[] {
  return [
    ...input.agents.map((agent) => agentItem(agent, input)),
    ...input.rooms.map((room) => roomItem(room, input)),
  ];
}

function rankItem(item: SwitcherItem, needle: string): Ranked | null {
  const name = matchText(item.name, needle);
  const title = item.title ? matchText(item.title, needle) : null;
  if (!name && !title) return null;
  const withRanges = {
    ...item,
    nameRanges: name?.ranges ?? [],
    titleRanges: title?.ranges ?? [],
  };
  return { item: withRanges, score: scoreOf(name, title) };
}

const byName = (a: SwitcherItem, b: SwitcherItem): number =>
  a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

function byQueryRank(a: Ranked, b: Ranked): number {
  return a.score - b.score || byName(a.item, b.item);
}

/** Empty query order: unread, then recents (most recent first), then alphabetical. */
function emptyOrder(recents: readonly string[]): (a: SwitcherItem, b: SwitcherItem) => number {
  const rank = (item: SwitcherItem): number => {
    const at = recents.indexOf(item.id);
    return at < 0 ? recents.length : at;
  };
  return (a, b) => Number(b.unread) - Number(a.unread) || rank(a) - rank(b) || byName(a, b);
}

function orderItems(items: SwitcherItem[], needle: string, recents: readonly string[]) {
  if (needle === '') return items.sort(emptyOrder(recents));
  const ranked: Ranked[] = [];
  for (const item of items) {
    const hit = rankItem(item, needle);
    if (hit) ranked.push(hit);
  }
  return ranked.sort(byQueryRank).map((hit) => hit.item);
}

/** Query without surrounding space and a leading @, lower-cased. */
function normalizeQuery(query: string): string {
  return query.trim().replace(/^@/, '').toLowerCase();
}

/**
 * Filters and ranks agents and rooms for the quick switcher. Matching is case-insensitive on the
 * agent handle (with or without @), the agent title and the room name; word-prefix matches rank
 * above substring matches. With no query the order is unread, recents, then alphabetical.
 * Hidden agents only show, in their own section, when a query matches them.
 * @param input - the data, flags, recents, current id and query.
 * @returns the sections, the New agent row (always last) and the row count.
 */
export function matchQuickSwitcher(input: MatchInput): SwitcherResult {
  const needle = normalizeQuery(input.query);
  const all = baseItems(input);
  const pick = (keep: (item: SwitcherItem) => boolean) =>
    orderItems(all.filter(keep), needle, input.recents);
  const sections: SwitcherSection[] = [
    {
      key: 'agents',
      label: SECTION_LABELS.agents,
      items: pick((i) => i.kind === 'agent' && !i.hidden),
    },
    { key: 'rooms', label: SECTION_LABELS.rooms, items: pick((i) => i.kind === 'room') },
    { key: 'hidden', label: SECTION_LABELS.hidden, items: needle ? pick((i) => i.hidden) : [] },
  ];
  const shown = sections.filter((section) => section.items.length > 0);
  const count = shown.reduce((sum, section) => sum + section.items.length, 0);
  const trimmed = input.query.trim();
  return {
    sections: shown,
    newAgent: { query: count === 0 && trimmed !== '' ? trimmed : undefined },
    count,
  };
}

import type { Room } from '@magnet/api-contract';
import type { Agent } from '../api';
import { formatHandle } from './handle';
import type { WorkingStatus } from './WorkingStatus';

export type SwitcherAgent = Agent;

export type MatchRange = [number, number];

export type SectionKey = 'agents' | 'rooms' | 'hidden';

export const SECTION_LABELS: Readonly<Record<SectionKey, string>> = {
  agents: 'AGENTS',
  rooms: 'ROOMS',
  hidden: 'HIDDEN',
};

export interface SwitcherItem {
  kind: 'agent' | 'room';
  id: string;
  name: string;
  title: string;
  agent?: SwitcherAgent;
  unread: boolean;
  working?: WorkingStatus;
  current: boolean;
  hidden: boolean;
  archived: boolean;
  nameRanges: MatchRange[];
  titleRanges: MatchRange[];
}

export interface SwitcherSection {
  key: SectionKey;
  label: string;
  items: SwitcherItem[];
}

export interface NewAgentRow {
  query: string | undefined;
}

export interface SwitcherResult {
  sections: SwitcherSection[];
  newAgent: NewAgentRow;
  count: number;
}

export interface MatchInput {
  agents: readonly SwitcherAgent[];
  rooms: readonly Room[];
  unreadIds: ReadonlySet<string>;
  hiddenIds: ReadonlySet<string>;
  workingStatuses: Readonly<Record<string, WorkingStatus>>;
  recents: readonly string[];
  currentId: string;
  query: string;
}

interface TextMatch {
  ranges: MatchRange[];
  prefix: boolean;
}

const isWordChar = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char);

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

function normalizeQuery(query: string): string {
  return query.trim().replace(/^@/, '').toLowerCase();
}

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

import type { Room } from '@magnet/api-contract';
import { matchQuickSwitcher, type MatchInput, type SwitcherAgent } from './quickSwitcherMatch';

const agent = (id: string, handle: string, title?: string): SwitcherAgent => ({
  id,
  handle,
  status: 'active',
  title,
});
const room = (id: string, title: string, archived = false): Room => ({
  id,
  title,
  lead_agent_id: null,
  archived_at: archived ? '2025-01-01T00:00:00Z' : null,
  version: 1,
  created_at: '2025-01-01T00:00:00Z',
});

function run(over: Partial<MatchInput> = {}) {
  return matchQuickSwitcher({
    agents: [
      agent('A1', 'ada', 'Lead engineer'),
      agent('A2', 'sam', 'Designer'),
      agent('A3', 'atlas', 'Planner'),
    ],
    rooms: [room('R1', 'Launch plan'), room('R2', 'Standup', true)],
    unreadIds: new Set(),
    hiddenIds: new Set(),
    workingStatuses: {},
    recents: [],
    currentId: '',
    query: '',
    ...over,
  });
}

const ids = (result: ReturnType<typeof run>, key: string): string[] =>
  result.sections.find((s) => s.key === key)?.items.map((i) => i.id) ?? [];

describe('matchQuickSwitcher', () => {
  it('orders an empty query alphabetically in AGENTS and ROOMS', () => {
    const result = run();
    expect(result.sections.map((s) => s.label)).toEqual(['AGENTS', 'ROOMS']);
    expect(ids(result, 'agents')).toEqual(['A1', 'A3', 'A2']);
    expect(ids(result, 'rooms')).toEqual(['R1', 'R2']);
  });

  it('puts unread first, then recents, then alphabetical', () => {
    const result = run({ unreadIds: new Set(['A2']), recents: ['A3', 'A2'] });
    expect(ids(result, 'agents')).toEqual(['A2', 'A3', 'A1']);
    expect(ids(run({ recents: ['R2'] }), 'rooms')).toEqual(['R2', 'R1']);
  });

  it('matches the handle with or without @, case-insensitively', () => {
    expect(ids(run({ query: 'SAM' }), 'agents')).toEqual(['A2']);
    expect(ids(run({ query: '@sam' }), 'agents')).toEqual(['A2']);
  });

  it('matches the title and the room name', () => {
    const result = run({ query: 'design' });
    expect(ids(result, 'agents')).toEqual(['A2']);
    expect(result.sections[0]?.items[0]?.titleRanges).toEqual([[0, 6]]);
    expect(ids(run({ query: 'launch' }), 'rooms')).toEqual(['R1']);
  });

  it('ranks word-prefix above plain substring', () => {
    const result = run({
      agents: [agent('X1', 'banana'), agent('X2', 'nan')],
      rooms: [],
      query: 'nan',
    });
    expect(ids(result, 'agents')).toEqual(['X2', 'X1']);
    const word = run({ rooms: [room('R3', 'big plan'), room('R4', 'airplane')], query: 'plan' });
    expect(ids(word, 'rooms')).toEqual(['R3', 'R4']);
  });

  it('returns highlight ranges on the displayed text', () => {
    const item = run({ query: 'sam' }).sections[0]?.items[0];
    expect(item?.name).toBe('@sam');
    expect(item?.nameRanges).toEqual([[1, 4]]);
    const r = run({ query: 'plan' }).sections.find((s) => s.key === 'rooms')?.items[0];
    expect(r?.nameRanges).toEqual([[7, 11]]);
  });

  it('flags the current item', () => {
    const result = run({ currentId: 'R1' });
    expect(result.sections[1]?.items.find((i) => i.current)?.id).toBe('R1');
    expect(result.sections[0]?.items.some((i) => i.current)).toBe(false);
  });

  it('carries unread, working and archived flags', () => {
    const working = { label: 'Working for @ada', threadId: 't', messageId: 'm' };
    const result = run({ unreadIds: new Set(['A1']), workingStatuses: { A2: working } });
    const agents = result.sections[0]?.items ?? [];
    expect(agents.find((i) => i.id === 'A1')?.unread).toBe(true);
    expect(agents.find((i) => i.id === 'A2')?.working).toBe(working);
    expect(result.sections[1]?.items.find((i) => i.id === 'R2')?.archived).toBe(true);
  });

  it('shows hidden agents only for a matching query, in HIDDEN only', () => {
    const hiddenIds = new Set(['A2']);
    const none = run({ hiddenIds });
    expect(ids(none, 'agents')).toEqual(['A1', 'A3']);
    expect(ids(none, 'hidden')).toEqual([]);
    const hit = run({ hiddenIds, query: 'sam' });
    expect(hit.sections.map((s) => s.key)).toEqual(['hidden']);
    expect(hit.sections[0]?.items[0]?.hidden).toBe(true);
    expect(run({ hiddenIds, query: 'ada' }).sections.map((s) => s.key)).toEqual(['agents']);
  });

  it('has a New agent row without a query when something matched', () => {
    expect(run().newAgent).toEqual({ query: undefined });
    expect(run({ query: 'sam' }).newAgent).toEqual({ query: undefined });
  });

  it('carries the trimmed query in the New agent row when nothing matched', () => {
    const result = run({ query: '  zzz ' });
    expect(result.sections).toEqual([]);
    expect(result.count).toBe(0);
    expect(result.newAgent).toEqual({ query: 'zzz' });
  });

  it('counts the agent and room rows', () => {
    expect(run().count).toBe(5);
  });
});

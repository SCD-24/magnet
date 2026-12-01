import type { Room } from '@magnet/api-contract';
import type { Agent } from '../api';
import { firstRoomLabel, firstRoomPreset } from './roomPreset';

const agent = (n: number, status = 'active'): Agent => ({
  id: 'A' + String(n),
  handle: 'a' + String(n),
  status,
  version: 1,
});
const room = (archived: boolean): Room => ({
  id: 'R1',
  title: 'Launch',
  lead_agent_id: null,
  archived_at: archived ? '2026-01-01T00:00:00Z' : null,
  version: 1,
  created_at: '2025-01-02T03:04:05.000Z',
});

describe('firstRoomPreset', () => {
  it('is Team with the agents in rail order when there are 2+ agents and no room', () => {
    expect(firstRoomPreset([agent(1), agent(2), agent(3)], [])).toEqual({
      title: 'Team',
      agentIds: ['A1', 'A2', 'A3'],
    });
  });

  it('takes the first 8 active agents and skips archived ones', () => {
    const agents = [agent(0, 'archived'), ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => agent(n))];
    expect(firstRoomPreset(agents, [])?.agentIds).toEqual([
      'A1',
      'A2',
      'A3',
      'A4',
      'A5',
      'A6',
      'A7',
      'A8',
    ]);
  });

  it('is absent with fewer than 2 active agents', () => {
    expect(firstRoomPreset([], [])).toBeUndefined();
    expect(firstRoomPreset([agent(1)], [])).toBeUndefined();
    expect(firstRoomPreset([agent(1), agent(2, 'archived')], [])).toBeUndefined();
  });

  it('is absent once a room exists, and an archived room does not count', () => {
    expect(firstRoomPreset([agent(1), agent(2)], [room(false)])).toBeUndefined();
    expect(firstRoomPreset([agent(1), agent(2)], [room(true)])).toBeDefined();
  });
});

describe('firstRoomLabel', () => {
  const agents = (count: number): Agent[] => Array.from({ length: count }, (_, n) => agent(n + 1));

  it('says all agents when they all fit, else the count that does', () => {
    const eight = agents(8);
    expect(firstRoomLabel(firstRoomPreset(eight, [])!, eight)).toBe('New room with all agents');
    const nine = agents(9);
    expect(firstRoomLabel(firstRoomPreset(nine, [])!, nine)).toBe('New room with 8 agents');
  });
});

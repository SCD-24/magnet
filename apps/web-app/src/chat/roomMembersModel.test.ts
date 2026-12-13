import type { RoomMember } from '@magnet/api-contract';
import type { RoomDetail } from '../roomsApi';
import {
  leadMenuLabel,
  memberViews,
  memberWorkingIds,
  needsLead,
  type MemberView,
} from './roomMembersModel';

const JOINED = '2026-03-01T09:00:00.000Z';
const member = (agentId: string): RoomMember => ({
  room_id: 'r1',
  agent_id: agentId,
  wake: 'mention',
  joined_at: JOINED,
});
const ROOM: RoomDetail = {
  id: 'r1',
  title: 'Launch plan',
  lead_agent_id: null,
  archived_at: null,
  version: 1,
  created_at: JOINED,
  members: [member('a'), member('b')],
};
const view = (lead: boolean): MemberView => ({
  agent: { id: 'a', handle: 'a-bot', status: 'active' },
  member: member('a'),
  title: 'Agent',
  lead,
  working: false,
  unread: false,
});

describe('leadMenuLabel', () => {
  it('offers Make lead to a member that is not the lead, whatever the room size', () => {
    expect(leadMenuLabel(view(false), 1)).toBe('Make lead');
    expect(leadMenuLabel(view(false), 3)).toBe('Make lead');
  });

  it('offers Clear lead only in a one-member room', () => {
    expect(leadMenuLabel(view(true), 1)).toBe('Clear lead');
    expect(leadMenuLabel(view(true), 2)).toBeNull();
  });
});

describe('needsLead', () => {
  it('is true for an active room with 2+ members and no lead', () => {
    expect(needsLead(ROOM)).toBe(true);
  });

  it('is false when the room has a lead, even one that is not a known agent', () => {
    expect(needsLead({ ...ROOM, lead_agent_id: 'archived-agent' })).toBe(false);
  });

  it('is false for a room with fewer than 2 members or an archived room', () => {
    expect(needsLead({ ...ROOM, members: [member('a')] })).toBe(false);
    expect(needsLead({ ...ROOM, archived_at: JOINED })).toBe(false);
  });
});

describe('member working state', () => {
  const agents = [
    { id: 'a', handle: 'a-bot', status: 'active' as const },
    { id: 'b', handle: 'b-bot', status: 'active' as const },
  ];
  const input = (workingIds: readonly string[]) => ({
    detail: ROOM,
    agents,
    workingIds,
    unreadIds: new Set<string>(),
  });
  const workingFor = { b: { senderAgentId: 'a', messageId: 'm1', threadId: 't1', taskId: 'k1' } };

  it('shows an agent that is only working for another agent as working, like the rail', () => {
    const ids = memberWorkingIds([], workingFor);
    expect(memberViews(input(ids)).map((v) => v.working)).toEqual([false, true]);
  });

  it('keeps agents with a pending task in the room and lists each agent once', () => {
    expect(memberWorkingIds(['a', 'b'], workingFor)).toEqual(['a', 'b']);
    expect(memberWorkingIds(['a'], workingFor)).toEqual(['a', 'b']);
  });

  it('is the room list alone when the rail has no trackers', () => {
    expect(memberWorkingIds(['a'])).toEqual(['a']);
  });
});

import type { RoomMember } from '@magnet/api-contract';
import type { Agent } from '../api';
import { agentRoleTitle } from './agentLogo';
import type { RoomDetail } from '../roomsApi';

export const MAX_ROOM_MEMBERS = 8;
export const LEAD_MIN_MEMBERS = 2;
export const ROOM_MEMBERS_ID = 'room-members-popover';

export type MemberAgent = Agent;

export interface MemberView {
  agent: MemberAgent;
  member: RoomMember;
  title: string;
  lead: boolean;
  working: boolean;
  unread: boolean;
}

export interface MemberViewInput {
  detail: RoomDetail;
  agents: Agent[];
  workingIds: readonly string[];
  unreadIds: ReadonlySet<string>;
}

export function agentTitle(agent: MemberAgent): string {
  const own = agent.title?.trim();
  return own ? own : agentRoleTitle(agent);
}

export function memberViews(input: MemberViewInput): MemberView[] {
  const { detail, agents, workingIds, unreadIds } = input;
  const views: MemberView[] = [];
  for (const member of detail.members) {
    const agent = agents.find((candidate) => candidate.id === member.agent_id);
    if (!agent) continue;
    views.push({
      agent,
      member,
      title: agentTitle(agent),
      lead: detail.lead_agent_id === agent.id,
      working: workingIds.includes(agent.id),
      unread: unreadIds.has(agent.id),
    });
  }
  return views;
}

export function memberWorkingIds(
  roomWorkingIds: readonly string[],
  workingFor: Readonly<Record<string, unknown>> = {},
): string[] {
  return [...new Set([...roomWorkingIds, ...Object.keys(workingFor)])];
}

export function leadMenuLabel(view: MemberView, memberCount: number): string | null {
  if (!view.lead) return 'Make lead';
  return memberCount < LEAD_MIN_MEMBERS ? 'Clear lead' : null;
}

export function needsLead(detail: RoomDetail): boolean {
  const open = detail.archived_at === null;
  return open && detail.lead_agent_id === null && detail.members.length >= LEAD_MIN_MEMBERS;
}

export function triggerLabel(count: number, working: number): string {
  return working > 0
    ? `Members, ${String(count)}, ${String(working)} working`
    : `Members, ${String(count)}`;
}

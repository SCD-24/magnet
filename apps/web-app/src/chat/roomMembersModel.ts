import type { RoomMember } from '@magnet/api-contract';
import type { Agent } from '../api';
import { agentRoleTitle } from './agentLogo';
import type { RoomDetail } from '../roomsApi';

/** The Platform's cap on agent members of one room (409 `member_limit` beyond it). */
export const MAX_ROOM_MEMBERS = 8;
/** Id shared by the Members trigger and the popover it opens. */
export const ROOM_MEMBERS_ID = 'room-members-popover';

/** Agent as the member list sees it: the API agent plus an optional title. */
export type MemberAgent = Agent & { title?: string | null };

/** One member row's data. */
export interface MemberView {
  agent: MemberAgent;
  member: RoomMember;
  title: string;
  lead: boolean;
  working: boolean;
  unread: boolean;
}

/** What the member list needs to know about the room around the members. */
export interface MemberViewInput {
  detail: RoomDetail;
  agents: Agent[];
  workingIds: readonly string[];
  unreadIds: ReadonlySet<string>;
}

/**
 * The title shown under a handle: the agent's own title, else its role title.
 * @param agent - the agent.
 * @returns a non-empty title.
 */
export function agentTitle(agent: MemberAgent): string {
  const own = agent.title?.trim();
  return own ? own : agentRoleTitle(agent);
}

/**
 * Joins room members with their agents, in member order; a member whose agent is unknown is left out.
 * @param input - the room, the agent list and the working and unread sets.
 * @returns the rows to show.
 */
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

/**
 * Accessible name of the Members trigger.
 * @param count - members in the room.
 * @param working - members working right now.
 * @returns for example "Members, 3, 1 working".
 */
export function triggerLabel(count: number, working: number): string {
  return working > 0
    ? `Members, ${String(count)}, ${String(working)} working`
    : `Members, ${String(count)}`;
}

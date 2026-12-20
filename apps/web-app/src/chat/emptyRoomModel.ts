import type { Agent } from '../api';
import { formatHandle } from './handle';

export const EMPTY_ROOM_AVATARS = 4;
export const EMPTY_ROOM_ADD_BUTTONS = 3;
export const MIN_TEAM = 2;

export interface EmptyRoomView {
  active: Agent[];
  lead: Agent | undefined;
  heading: string;
  body: string;
  chips: string[];
}

export interface EmptyRoomInput {
  title: string;
  members: readonly Agent[];
  leadAgentId: string | null;
  archived: boolean;
}

const ARCHIVED_BODY = 'It has no messages.';
const NO_MEMBERS_BODY = 'Add an agent to start.';
const PICK_LEAD_BODY = 'Pick a lead below, so messages that name no one have one answer.';
const LEAD_ARCHIVED_BODY = 'Messages that name no one have no one to answer. Name a member.';

function isActive(agent: Agent): boolean {
  return agent.status !== 'archived';
}

function headingOf(title: string, archived: boolean, active: Agent[]): string {
  if (archived) return title + ' is archived';
  if (active.length === 0) return title + ' has no members';
  return title + ' is ready';
}

function bodyOf(active: Agent[], lead: Agent | undefined, leadAgentId: string | null): string {
  if (active.length === 0) return NO_MEMBERS_BODY;
  if (lead && active.length === 1) {
    return `Messages that name no one go to ${formatHandle(lead.handle)}.`;
  }
  if (lead) {
    const named = `Messages that name no one go to ${formatHandle(lead.handle)}.`;
    return `${named} @everyone asks all ${active.length} members.`;
  }
  if (active.length === 1) return `Messages go to ${formatHandle(active[0]!.handle)}.`;
  return leadAgentId === null ? PICK_LEAD_BODY : LEAD_ARCHIVED_BODY;
}

function chipsOf(active: Agent[], lead: Agent | undefined): string[] {
  const first = lead ?? active[0];
  if (!first) return [];
  const handle = formatHandle(first.handle);
  if (active.length < MIN_TEAM) {
    return [`${handle} what can you help this room with?`, `${handle} plan the first task.`];
  }
  const other = active.find((agent) => agent.id !== first.id);
  const assign = other ? ` and assign it to ${formatHandle(other.handle)}` : '';
  return [
    `${handle} what should we tackle first?`,
    '@everyone introduce yourselves in one line each.',
    `${handle} plan the first task${assign}.`,
  ];
}

export function emptyRoomView(input: EmptyRoomInput): EmptyRoomView {
  const active = input.members.filter(isActive);
  const lead = active.find((agent) => agent.id === input.leadAgentId);
  const heading = headingOf(input.title, input.archived, active);
  if (input.archived) return { active, lead, heading, body: ARCHIVED_BODY, chips: [] };
  return {
    active,
    lead,
    heading,
    body: bodyOf(active, lead, input.leadAgentId),
    chips: chipsOf(active, lead),
  };
}

export function addCandidates(agents: readonly Agent[], members: readonly Agent[]): Agent[] {
  const ids = new Set(members.map((member) => member.id));
  return agents.filter((agent) => isActive(agent) && !ids.has(agent.id));
}

import type { Agent } from '../api';
import { formatHandle } from './handle';

/** Members shown as avatars in the empty room before a "+N" circle. */
export const EMPTY_ROOM_AVATARS = 4;
/** Agents offered as one-click "Add @handle" buttons in a room with fewer than two members. */
export const EMPTY_ROOM_ADD_BUTTONS = 3;
/** Members a room needs to be a team: below this it offers to add agents. */
export const MIN_TEAM = 2;

/** What the empty room says and offers, derived from the room and its members. */
export interface EmptyRoomView {
  /** Non-archived members, in member order. */
  active: Agent[];
  /** The lead when it is a non-archived member. */
  lead: Agent | undefined;
  /** The heading: ready, archived, or has no members. */
  heading: string;
  /** The body line under the heading. */
  body: string;
  /** Draft texts for the chips; empty when none are offered. */
  chips: string[];
}

/** The room facts the view depends on. */
export interface EmptyRoomInput {
  title: string;
  members: readonly Agent[];
  leadAgentId: string | null;
  archived: boolean;
}

const ARCHIVED_BODY = 'It has no messages.';
const NO_MEMBERS_BODY = 'Add an agent to start.';
const PICK_LEAD_BODY = 'Pick a lead below, so messages that name no one have one answer.';
/** The lead is archived: the Pick a lead prompt does not show (the room still names a lead). */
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
  // A named lead that is not an active member is archived: PickLeadPrompt only shows for no lead.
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

/**
 * What an empty room shows. A lead that is archived counts as no usable lead (as the header
 * does). An archived room has no chips: its composer is disabled.
 * @param input - the room's title, members, lead id and whether it is archived.
 * @returns the active members, the usable lead, the heading, the body line and the chip drafts.
 */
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

/**
 * The agents that could still join the room: active and not a member.
 * @param agents - every agent.
 * @param members - the room's member agents.
 * @returns the candidates, in agent order.
 */
export function addCandidates(agents: readonly Agent[], members: readonly Agent[]): Agent[] {
  const ids = new Set(members.map((member) => member.id));
  return agents.filter((agent) => isActive(agent) && !ids.has(agent.id));
}

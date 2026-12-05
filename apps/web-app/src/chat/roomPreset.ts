import type { Room } from '@magnet/api-contract';
import type { Agent } from '../api';
import { MAX_ROOM_MEMBERS } from './roomMembersModel';

/** Fewer agents than this and a room is no more than a chat. */
const PRESET_AGENTS_MIN = 2;
const PRESET_TITLE = 'Team';

/** What the New room form starts with. */
export interface RoomPreset {
  title: string;
  agentIds: string[];
  /** The user's own draft, handed back after New agent: its title is theirs, so focus does not select it. */
  resumed?: boolean;
}

/**
 * The prefilled New room for a user who has several agents and no room yet: one click to a first
 * team. Archived agents and archived rooms do not count. Any other user gets an empty form.
 * @param agents - the agents in rail order.
 * @param rooms - the user's rooms, archived ones included.
 * @returns the preset, or undefined when the form should start empty.
 */
export function firstRoomPreset(agents: Agent[], rooms: Room[]): RoomPreset | undefined {
  const active = agents.filter((agent) => agent.status !== 'archived');
  if (active.length < PRESET_AGENTS_MIN || rooms.some((room) => room.archived_at === null))
    return undefined;
  return {
    title: PRESET_TITLE,
    agentIds: active.slice(0, MAX_ROOM_MEMBERS).map((agent) => agent.id),
  };
}

/**
 * The label of the rail hint's button: it names what the dialog will start with.
 * @param preset - the preset the dialog will open with.
 * @param agents - the agents in rail order.
 * @returns "New room with all agents", or "New room with 8 agents" when more than 8 do not fit.
 */
export function firstRoomLabel(preset: RoomPreset, agents: Agent[]): string {
  const active = agents.filter((agent) => agent.status !== 'archived').length;
  return preset.agentIds.length < active
    ? 'New room with ' + String(preset.agentIds.length) + ' agents'
    : 'New room with all agents';
}

import type { Room } from '@magnet/api-contract';
import type { Agent } from '../api';

/** The most agents a room holds; the Platform enforces it too. */
const PRESET_MEMBERS_MAX = 8;
/** Fewer agents than this and a room is no more than a chat. */
const PRESET_AGENTS_MIN = 2;
const PRESET_TITLE = 'Team';

/** What the New room form starts with. */
export interface RoomPreset {
  title: string;
  agentIds: string[];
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
    agentIds: active.slice(0, PRESET_MEMBERS_MAX).map((agent) => agent.id),
  };
}

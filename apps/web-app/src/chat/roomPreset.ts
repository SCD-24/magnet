import type { Room } from '@magnet/api-contract';
import type { Agent } from '../api';
import { MAX_ROOM_MEMBERS } from './roomMembersModel';

const PRESET_AGENTS_MIN = 2;
const PRESET_TITLE = 'Team';

export interface RoomPreset {
  title: string;
  agentIds: string[];
  resumed?: boolean;
}

export function firstRoomPreset(agents: Agent[], rooms: Room[]): RoomPreset | undefined {
  const active = agents.filter((agent) => agent.status !== 'archived');
  if (active.length < PRESET_AGENTS_MIN || rooms.some((room) => room.archived_at === null))
    return undefined;
  return {
    title: PRESET_TITLE,
    agentIds: active.slice(0, MAX_ROOM_MEMBERS).map((agent) => agent.id),
  };
}

export function firstRoomLabel(preset: RoomPreset, agents: Agent[]): string {
  const active = agents.filter((agent) => agent.status !== 'archived').length;
  return preset.agentIds.length < active
    ? 'New room with ' + String(preset.agentIds.length) + ' agents'
    : 'New room with all agents';
}

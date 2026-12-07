import type { Room } from '@magnet/api-contract';
import type { Agent } from '../api';
import { formatHandle } from '../chat/handle';
import type { FolderNames } from './folders';

/**
 * Display names of the agents and rooms by id: an agent shows its handle, a room its title.
 * @param agents - the user's agents.
 * @param rooms - the user's rooms; none known leaves the room folders showing their ids.
 * @returns the names folderLabel reads.
 */
export function folderNamesOf(agents: readonly Agent[], rooms: readonly Room[] = []): FolderNames {
  return {
    agents: new Map(agents.map((agent) => [agent.id, formatHandle(agent.handle)])),
    rooms: new Map(rooms.map((room) => [room.id, room.title])),
  };
}

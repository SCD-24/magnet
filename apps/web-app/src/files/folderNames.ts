import type { Room } from '@magnet/api-contract';
import type { Agent } from '../api';
import { formatHandle } from '../chat/handle';
import type { FolderNames } from './folders';

export function folderNamesOf(agents: readonly Agent[], rooms: readonly Room[] = []): FolderNames {
  return {
    agents: new Map(agents.map((agent) => [agent.id, formatHandle(agent.handle)])),
    rooms: new Map(rooms.map((room) => [room.id, room.title])),
  };
}

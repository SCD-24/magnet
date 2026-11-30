import { forkCommands } from './forkCommands';
import { threadInfoCommands } from './threadInfoCommands';
import { threadStateCommands } from './threadStateCommands';
import type { SlashCommand } from './types';

/**
 * The thread commands, in /help order: /compact, /context, /btw (rooms and 1:1 chats), /resume,
 * /rename, /archive, /goal, then /fork and /rewind. 1:1 /resume, /rename and /archive share
 * their names with the room commands, which are offered on the other surface.
 */
export const threadCommands: readonly SlashCommand[] = [
  ...threadInfoCommands,
  ...threadStateCommands,
  ...forkCommands,
];

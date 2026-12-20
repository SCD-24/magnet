import { forkCommands } from './forkCommands';
import { threadInfoCommands } from './threadInfoCommands';
import { threadStateCommands } from './threadStateCommands';
import type { SlashCommand } from './types';

export const threadCommands: readonly SlashCommand[] = [
  ...threadInfoCommands,
  ...threadStateCommands,
  ...forkCommands,
];

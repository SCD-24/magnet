import { memoryCommand } from './memoryCommand';
import { modelCommand } from './modelCommand';
import { panelCommands } from './panelCommands';
import { reportCommands } from './reportCommands';
import type { SlashCommand } from './types';

/** The slash commands about one agent; in a room they take '@handle'. */
export const agentCommands: readonly SlashCommand[] = [
  modelCommand,
  memoryCommand,
  ...panelCommands,
  ...reportCommands,
];

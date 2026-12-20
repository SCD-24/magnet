import { memoryCommand } from './memoryCommand';
import { modelCommand } from './modelCommand';
import { panelCommands } from './panelCommands';
import { reportCommands } from './reportCommands';
import type { SlashCommand } from './types';

export const agentCommands: readonly SlashCommand[] = [
  modelCommand,
  memoryCommand,
  ...panelCommands,
  ...reportCommands,
];

import { createComputerEraser, runAgentsStage } from './erase-user-computers.js';
import type { AgentsStageResult, ComputerEraser } from './erase-user-computers.js';
import type { ComputerClientOptions } from './client.js';

export const AGENTS_STAGE_DONE = 'agents_done';

export interface AgentsStageOptions {
  computers: ComputerEraser;
  purgeAgents(userId: string): Promise<void>;
}

export type AgentsStage = (userId: string) => Promise<AgentsStageResult>;

export function createAgentsStage(options: AgentsStageOptions): AgentsStage {
  return (userId) => runAgentsStage(options, userId);
}

export function createAgentsStageFor(
  client: ComputerClientOptions,
  purgeAgents: (userId: string) => Promise<void>,
): AgentsStage {
  return createAgentsStage({ computers: createComputerEraser(client), purgeAgents });
}

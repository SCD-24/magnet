import type { Agent } from '../api';
import { agentLogo, type AgentRole } from './agentLogo';

const BY_ROLE: Record<AgentRole, string[]> = {
  architect: [
    'Review our current architecture and list the biggest risks.',
    'Draft a design doc for a new feature.',
    'Compare two approaches for this problem and recommend one.',
  ],
  dev: [
    'Find the cause of a failing test and propose a fix.',
    'Implement a small feature and open a pull request.',
    'Review my latest changes and suggest improvements.',
  ],
  qa: [
    'Write a test plan for the latest feature.',
    'Look for edge cases we are not testing yet.',
    'Reproduce a reported bug and describe the steps.',
  ],
  pm: [
    'Summarize what the team shipped this week.',
    'Turn this idea into user stories with acceptance criteria.',
    'Help me prioritize the backlog.',
  ],
  design: [
    'Suggest improvements to this screen.',
    'Review our UI for accessibility problems.',
    'Sketch a layout for a new settings page.',
  ],
};

/** Starter prompts of the Assistant created for a new user. */
export const FIRST_AGENT_PROMPTS: readonly string[] = [
  'What can you help me with?',
  'Help me plan my day.',
  'Explain how agents work in Magnet.',
];

const FALLBACK: string[] = [
  'What can you help me with?',
  'Summarize what you are working on.',
  'Suggest a good first task for you.',
];

/**
 * Example prompts for an empty chat, chosen from the agent's role.
 * @param agent - id and handle, used to infer the role.
 * @returns 2-3 prompts; a generic list when the role is unknown.
 */
export function examplePrompts(agent: Pick<Agent, 'id' | 'handle'>): string[] {
  const { variant, matched } = agentLogo(agent);
  return matched ? [...BY_ROLE[variant as AgentRole]] : [...FALLBACK];
}

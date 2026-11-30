import type { AgentPanelSection, AgentPanelTab } from '../useAgentPanel';
import { agentCommand } from './agentCommandSupport';
import type { SlashCommand } from './types';

interface PanelCommand {
  name: string;
  aliases?: readonly string[];
  description: string;
  tab: AgentPanelTab;
  section: AgentPanelSection;
}

const PANEL_COMMANDS: readonly PanelCommand[] = [
  { name: 'skills', description: "Open the agent's skills", tab: 'overview', section: 'skills' },
  {
    name: 'tools',
    aliases: ['mcp'],
    description: "Open the agent's tools and connections",
    tab: 'overview',
    section: 'connections',
  },
  {
    name: 'permissions',
    description: "Open the agent's permissions",
    tab: 'overview',
    section: 'permissions',
  },
  {
    name: 'delegates',
    description: 'Open who the agent can delegate to',
    tab: 'overview',
    section: 'delegates',
  },
  { name: 'profile', description: "Open the agent's profile", tab: 'overview', section: 'profile' },
  {
    name: 'computer',
    description: "Open the agent's computer",
    tab: 'computer',
    section: 'computer',
  },
];

const scheduleCommand = agentCommand(
  { name: 'schedule', aliases: ['routine'], description: 'Schedule a routine for the agent' },
  (ctx, { agent }) => ctx.navigation.openRoutineDialog(agent.id),
);

/** The commands that open a part of the agent panel, and `/schedule`. */
export const panelCommands: readonly SlashCommand[] = [
  ...PANEL_COMMANDS.map(({ tab, section, ...spec }) =>
    agentCommand(spec, (ctx, { agent }) => ctx.openPanelTab(tab, { agentId: agent.id, section })),
  ),
  scheduleCommand,
];

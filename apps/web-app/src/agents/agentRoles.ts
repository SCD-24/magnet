import type { NewAgentRole } from '../api';
import { logoSrc, type AgentLogoVariant } from '../chat/agentLogo';

/** One role card of the New agent modal. */
export interface RoleOption {
  role: NewAgentRole;
  label: string;
  /** One line describing the role. */
  description: string;
  /** Handle suggested when the role is picked. */
  suggestedHandle: string;
  /** Title suggested when the role is picked. */
  suggestedTitle: string;
  /** Colored mark shown on the card. */
  logo: AgentLogoVariant;
}

/** The roles a new agent can start from, in card order. */
export const ROLE_OPTIONS: readonly RoleOption[] = [
  {
    role: 'coordinator',
    label: 'Coordinator',
    description: 'Breaks goals into steps and routes work to teammates.',
    suggestedHandle: 'coordinator',
    suggestedTitle: 'Coordinator',
    logo: 'architect',
  },
  {
    role: 'dev',
    label: 'Dev',
    description: 'Writes, tests and explains code.',
    suggestedHandle: 'dev-agent',
    suggestedTitle: 'Developer',
    logo: 'dev',
  },
  {
    role: 'design',
    label: 'Design',
    description: 'Shapes accessible interfaces and user flows.',
    suggestedHandle: 'design-agent',
    suggestedTitle: 'Designer',
    logo: 'design',
  },
  {
    role: 'qa',
    label: 'QA',
    description: 'Finds defects and verifies fixes.',
    suggestedHandle: 'qa-agent',
    suggestedTitle: 'QA engineer',
    logo: 'qa',
  },
  {
    role: 'pm',
    label: 'PM',
    description: 'Clarifies goals, requirements and priorities.',
    suggestedHandle: 'pm-agent',
    suggestedTitle: 'Product manager',
    logo: 'pm',
  },
  {
    role: 'custom',
    label: 'Custom',
    description: 'A general assistant you shape yourself.',
    suggestedHandle: 'my-agent',
    suggestedTitle: '',
    logo: 'neutral-a',
  },
];

/**
 * Finds a role's card data.
 * @param role - the role.
 * @returns its option.
 */
export function roleOption(role: NewAgentRole): RoleOption {
  return ROLE_OPTIONS.find((option) => option.role === role) ?? ROLE_OPTIONS[0];
}

/**
 * Public URL of a role's colored mark.
 * @param option - the role option.
 * @returns the SVG url.
 */
export function roleLogoSrc(option: RoleOption): string {
  return logoSrc(option.logo);
}

import { GENERAL_SETUP_KEY } from '@magnet/api-contract/setups';
import type { AgentTemplateItem } from '../agentsPage/agentTemplatesApi';
import { logoSrc, type AgentLogoVariant } from '../chat/agentLogo';

/** Choice of the New agent modal that starts from a blank agent (role `custom`). */
export const SCRATCH = 'start-from-scratch';

/** One card of the New agent modal: an agent definition, or Start from scratch. */
export interface StartOption {
  /** Template key, or {@link SCRATCH}. */
  key: string;
  label: string;
  /** One line describing the definition. */
  description: string;
  /** Handle suggested when the card is picked. */
  suggestedHandle: string;
  /** Title suggested when the card is picked. */
  suggestedTitle: string;
  /** Colored mark shown on the card. */
  logo: AgentLogoVariant;
  /** Key of the setup the agent is created with; Start from scratch is General. */
  setupKey: string;
}

/** Colored marks of the built-in definitions that have one; every other card is neutral. */
const BUILTIN_LOGOS: Readonly<Record<string, AgentLogoVariant>> = {
  coordinator: 'architect',
  dev: 'dev',
  design: 'design',
  qa: 'qa',
  pm: 'pm',
};
const NEUTRAL_LOGO: AgentLogoVariant = 'neutral-a';

/** The Start from scratch card, always offered last. */
export const SCRATCH_OPTION: StartOption = {
  key: SCRATCH,
  label: 'Start from scratch',
  description: 'A blank agent you shape yourself.',
  suggestedHandle: 'my-agent',
  suggestedTitle: '',
  logo: NEUTRAL_LOGO,
  setupKey: GENERAL_SETUP_KEY,
};

function optionOf(template: AgentTemplateItem): StartOption {
  return {
    key: template.key,
    label: template.title,
    description: template.cardDescription || template.description,
    suggestedHandle: template.handleHint,
    suggestedTitle: template.title,
    logo: (template.builtin && BUILTIN_LOGOS[template.key]) || NEUTRAL_LOGO,
    setupKey: template.setupKey ?? GENERAL_SETUP_KEY,
  };
}

/**
 * The cards of the New agent modal: the user's definitions in API order, then Start from scratch.
 * @param templates - the user's effective agent definitions.
 * @returns the card options.
 */
export function startOptions(templates: readonly AgentTemplateItem[]): StartOption[] {
  return [...templates.map(optionOf), SCRATCH_OPTION];
}

/**
 * Public URL of a card's colored mark.
 * @param option - the card option.
 * @returns the SVG url.
 */
export function roleLogoSrc(option: StartOption): string {
  return logoSrc(option.logo);
}

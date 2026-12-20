import { GENERAL_SETUP_KEY } from '@magnet/api-contract/setups';
import type { AgentTemplateItem } from '../agentsPage/agentTemplatesApi';
import { logoSrc, type AgentLogoVariant } from '../chat/agentLogo';

export const SCRATCH = 'start-from-scratch';

export interface StartOption {
  key: string;
  label: string;
  description: string;
  suggestedHandle: string;
  suggestedTitle: string;
  logo: AgentLogoVariant;
  setupKey: string;
}

const BUILTIN_LOGOS: Readonly<Record<string, AgentLogoVariant>> = {
  coordinator: 'architect',
  dev: 'dev',
  design: 'design',
  qa: 'qa',
  pm: 'pm',
};
const NEUTRAL_LOGO: AgentLogoVariant = 'neutral-a';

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

export function startOptions(templates: readonly AgentTemplateItem[]): StartOption[] {
  return [...templates.map(optionOf), SCRATCH_OPTION];
}

export function roleLogoSrc(option: StartOption): string {
  return logoSrc(option.logo);
}

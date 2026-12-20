import type { Agent } from '../api';

export type AgentRole = 'architect' | 'dev' | 'qa' | 'pm' | 'design';

export type NeutralLogo = 'neutral-a' | 'neutral-b' | 'neutral-c';

export type AgentLogoVariant = AgentRole | NeutralLogo;

export interface AgentLogo {
  variant: AgentLogoVariant;
  src: string;
  matched: boolean;
}

const ROLE_WORDS: readonly { role: AgentRole; words: readonly string[] }[] = [
  { role: 'architect', words: ['architect', 'architecture', 'coordinator'] },
  { role: 'design', words: ['design', 'designer', 'ux'] },
  { role: 'qa', words: ['qa', 'quality'] },
  { role: 'pm', words: ['pm', 'product'] },
  { role: 'dev', words: ['dev', 'developer', 'engineer', 'engineering'] },
];

const NEUTRALS: readonly NeutralLogo[] = ['neutral-a', 'neutral-b', 'neutral-c'];
const INITIALS_LENGTH = 2;
const BRAND_LOGO = '/brand/logo-agent-';

function tokensOf(value: string): string[] {
  const splitCaps = value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return splitCaps
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part.length > 0);
}

function roleOf(tokens: readonly string[]): AgentRole | undefined {
  const hit = ROLE_WORDS.find((entry) => entry.words.some((word) => tokens.includes(word)));
  return hit?.role;
}

function neutralOf(seed: string): NeutralLogo {
  let hash = 0;
  for (const char of seed) hash += char.charCodeAt(0);
  return NEUTRALS[hash % NEUTRALS.length] ?? 'neutral-a';
}

export function logoSrc(variant: AgentLogoVariant): string {
  return `${BRAND_LOGO}${variant}.svg`;
}

export function agentLogo(agent: Pick<Agent, 'id' | 'handle'>): AgentLogo {
  const role = roleOf([...tokensOf(agent.handle), ...tokensOf(agent.id)]);
  if (role !== undefined) return { variant: role, src: logoSrc(role), matched: true };
  const variant = neutralOf(agent.id || agent.handle || 'agent');
  return { variant, src: logoSrc(variant), matched: false };
}

const ROLE_TITLES: Record<AgentRole, string> = {
  architect: 'Architect',
  dev: 'Developer',
  qa: 'QA',
  pm: 'Product manager',
  design: 'Designer',
};
const NEUTRAL_TITLE = 'Agent';

export function agentRoleTitle(agent: Pick<Agent, 'id' | 'handle'>): string {
  const { variant } = agentLogo(agent);
  return variant in ROLE_TITLES ? ROLE_TITLES[variant as AgentRole] : NEUTRAL_TITLE;
}

export function agentInitials(handle: string): string {
  const tokens = tokensOf(handle);
  const [first, second] = tokens;
  if (first === undefined) return '?';
  if (second === undefined) return first.slice(0, INITIALS_LENGTH).toUpperCase();
  return `${first[0] ?? ''}${second[0] ?? ''}`.toUpperCase();
}

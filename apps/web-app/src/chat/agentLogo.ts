import type { Agent } from '../api';

/**
 * Maps an agent to a colored brand mark.
 *
 * GET /v1/agents has no role or title, so the mark is chosen from the handle
 * and id only. Tokens are matched against the keywords below; the first role
 * that hits wins. Anything else gets a neutral mark, stable for a given id.
 * {@link agentInitials} is the text fallback when the image cannot be shown.
 */

/** Teammate roles that have a dedicated colored mark. */
export type AgentRole = 'architect' | 'dev' | 'qa' | 'pm' | 'design';

/** Neutral marks for agents that do not match a role. */
export type NeutralLogo = 'neutral-a' | 'neutral-b' | 'neutral-c';

/** A logo file under public/brand. */
export type AgentLogoVariant = AgentRole | NeutralLogo;

/** Logo chosen for an agent. */
export interface AgentLogo {
  variant: AgentLogoVariant;
  /** Public URL of the SVG mark. */
  src: string;
  /** True when a known role keyword matched. */
  matched: boolean;
}

/**
 * Whole-token keywords. Earlier roles win when a name contains more than one,
 * so "design-dev" stays design.
 */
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

/**
 * Public URL of a logo variant.
 * @param variant - the logo file name part.
 * @returns the SVG url.
 */
export function logoSrc(variant: AgentLogoVariant): string {
  return `${BRAND_LOGO}${variant}.svg`;
}

/**
 * Picks the brand mark for an agent from its handle and id.
 * @param agent - id and handle; model class is not a role and is ignored.
 * @returns the variant and its public SVG url.
 */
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

/**
 * Human-readable role title derived from the agent's logo variant.
 * @param agent - id and handle.
 * @returns the role title, or "Agent" when no role matched.
 */
export function agentRoleTitle(agent: Pick<Agent, 'id' | 'handle'>): string {
  const { variant } = agentLogo(agent);
  return variant in ROLE_TITLES ? ROLE_TITLES[variant as AgentRole] : NEUTRAL_TITLE;
}

/**
 * Short text shown when a logo image cannot be displayed.
 * One word uses its first letters; several words use their initials.
 * @param handle - the agent handle.
 * @returns one or two uppercase letters, or "?" when the handle is empty.
 */
export function agentInitials(handle: string): string {
  const tokens = tokensOf(handle);
  const [first, second] = tokens;
  if (first === undefined) return '?';
  if (second === undefined) return first.slice(0, INITIALS_LENGTH).toUpperCase();
  return `${first[0] ?? ''}${second[0] ?? ''}`.toUpperCase();
}

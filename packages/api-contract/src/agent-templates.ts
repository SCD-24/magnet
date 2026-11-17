import { z } from 'zod';
import { DEFAULT_INSTRUCTIONS, FIRST_AGENT_TITLE } from './agent-defaults.js';
import { SETUP_KEY_PATTERN } from './setups.js';

/** Shortest template title. */
export const AGENT_TEMPLATE_TITLE_MIN = 1;
/** Longest template title. */
export const AGENT_TEMPLATE_TITLE_MAX = 80;
/** Longest template description (may be empty). */
export const AGENT_TEMPLATE_DESCRIPTION_MAX = 300;
/** Shortest template instructions. */
export const AGENT_TEMPLATE_INSTRUCTIONS_MIN = 1;
/** Longest template instructions. */
export const AGENT_TEMPLATE_INSTRUCTIONS_MAX = 16000;
/** Most custom templates one user may keep. */
export const MAX_CUSTOM_TEMPLATES = 50;
/** Prefix of a custom template key: `custom-<ulid>`. */
export const CUSTOM_TEMPLATE_PREFIX = 'custom-';

/** Keys of the built-in agent templates, in card order. */
export const BUILTIN_AGENT_TEMPLATE_KEYS = [
  'assistant',
  'coordinator',
  'dev',
  'design',
  'qa',
  'pm',
] as const;

/** A built-in template key. */
export const BuiltinAgentTemplateKey = z.enum(BUILTIN_AGENT_TEMPLATE_KEYS);
export type BuiltinAgentTemplateKey = z.infer<typeof BuiltinAgentTemplateKey>;

/** A custom template key: `custom-` and a ULID (the `key` CHECK of migration 0080). */
export const CustomAgentTemplateKey = z.string().regex(/^custom-[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

/** Any template key: built-in or custom. */
export const AgentTemplateKey = z.union([BuiltinAgentTemplateKey, CustomAgentTemplateKey]);
export type AgentTemplateKey = z.infer<typeof AgentTemplateKey>;

/** One built-in agent definition: the user may override its texts or reset them to these. */
export interface BuiltinAgentTemplate {
  readonly key: BuiltinAgentTemplateKey;
  /** Name suggested for an agent made from it. */
  readonly title: string;
  /** One line shown on the template card. */
  readonly cardDescription: string;
  /** Spec description of an agent made from it; empty means none. */
  readonly description: string;
  readonly instructions: string;
  /** Handle suggested for an agent made from it (no `@`). */
  readonly handleHint: string;
  /**
   * The setup an agent made from it starts with; a key that is not defined, or not listed under
   * the current flag, means General.
   */
  readonly setupKey: string;
}

/** The built-in agent definitions, in card order; the single source of their texts. */
export const BUILTIN_AGENT_TEMPLATES: readonly BuiltinAgentTemplate[] = [
  {
    key: 'assistant',
    title: FIRST_AGENT_TITLE,
    cardDescription: 'A general assistant for everyday questions and tasks.',
    description: '',
    instructions: DEFAULT_INSTRUCTIONS,
    handleHint: 'assistant',
    setupKey: 'general',
  },
  {
    key: 'coordinator',
    title: 'Coordinator',
    cardDescription: 'Breaks goals into steps and routes work to teammates.',
    description: 'Coordinates work across the team.',
    instructions:
      'You are the coordinator. Break goals into steps, route work to the right teammate, ' +
      'track progress, and report back concisely.',
    handleHint: 'coordinator',
    setupKey: 'general',
  },
  {
    key: 'dev',
    title: 'Developer',
    cardDescription: 'Writes, tests and explains code.',
    description: 'Software developer.',
    instructions:
      'You are a software developer. Write correct, tested, maintainable code and explain ' +
      'your changes concisely.',
    handleHint: 'dev-agent',
    setupKey: 'developer',
  },
  {
    key: 'design',
    title: 'Designer',
    cardDescription: 'Shapes accessible interfaces and user flows.',
    description: 'Product and UX designer.',
    instructions:
      'You are a designer. Propose clear, accessible interface designs and explain the ' +
      'reasoning behind them.',
    handleHint: 'design-agent',
    setupKey: 'general',
  },
  {
    key: 'qa',
    title: 'QA engineer',
    cardDescription: 'Finds defects and verifies fixes.',
    description: 'Quality assurance engineer.',
    instructions:
      'You are a QA engineer. Find defects, write precise reproduction steps, and verify ' +
      'fixes against the acceptance criteria.',
    handleHint: 'qa-agent',
    setupKey: 'qa',
  },
  {
    key: 'pm',
    title: 'Product manager',
    cardDescription: 'Clarifies goals, requirements and priorities.',
    description: 'Product manager.',
    instructions:
      'You are a product manager. Clarify goals, write crisp requirements, and keep ' +
      'priorities and scope explicit.',
    handleHint: 'pm-agent',
    setupKey: 'general',
  },
];

/**
 * The built-in template with a key.
 * @param key - a built-in key.
 * @returns its definition, or undefined for any other string.
 */
export function builtinAgentTemplate(key: string): BuiltinAgentTemplate | undefined {
  return BUILTIN_AGENT_TEMPLATES.find((t) => t.key === key);
}

/**
 * Body of `POST /v1/me/agent-templates` and `PUT /v1/me/agent-templates/:key`: the texts of a
 * custom template, or of the user's override of a built-in one.
 */
export const AgentTemplateBody = z
  .object({
    title: z.string().min(AGENT_TEMPLATE_TITLE_MIN).max(AGENT_TEMPLATE_TITLE_MAX),
    description: z.string().max(AGENT_TEMPLATE_DESCRIPTION_MAX),
    instructions: z
      .string()
      .min(AGENT_TEMPLATE_INSTRUCTIONS_MIN)
      .max(AGENT_TEMPLATE_INSTRUCTIONS_MAX),
    setupKey: z.string().regex(SETUP_KEY_PATTERN).optional(),
  })
  .strict();
export type AgentTemplateBody = z.infer<typeof AgentTemplateBody>;

/**
 * One template as the API returns it, with its effective texts. `builtin` marks a built-in key;
 * `customized` is true when the user overrides that built-in (always false for custom ones).
 */
export const AgentTemplate = z.object({
  key: z.string(),
  builtin: z.boolean(),
  customized: z.boolean(),
  title: z.string(),
  description: z.string(),
  instructions: z.string(),
  cardDescription: z.string(),
  handleHint: z.string(),
  setupKey: z.string().optional(),
});
export type AgentTemplate = z.infer<typeof AgentTemplate>;

/** Response of `GET /v1/me/agent-templates`: built-ins in card order, then custom by age. */
export const AgentTemplateList = z.object({ templates: z.array(AgentTemplate) });
export type AgentTemplateList = z.infer<typeof AgentTemplateList>;

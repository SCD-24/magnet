import { z } from 'zod';
import { DEFAULT_INSTRUCTIONS, FIRST_AGENT_TITLE } from './agent-defaults.js';
import { SETUP_KEY_PATTERN } from './setups.js';

export const AGENT_TEMPLATE_TITLE_MIN = 1;
export const AGENT_TEMPLATE_TITLE_MAX = 80;
export const AGENT_TEMPLATE_DESCRIPTION_MAX = 300;
export const AGENT_TEMPLATE_INSTRUCTIONS_MIN = 1;
export const AGENT_TEMPLATE_INSTRUCTIONS_MAX = 16000;
export const MAX_CUSTOM_TEMPLATES = 50;
export const CUSTOM_TEMPLATE_PREFIX = 'custom-';

export const BUILTIN_AGENT_TEMPLATE_KEYS = [
  'assistant',
  'coordinator',
  'dev',
  'design',
  'qa',
  'pm',
] as const;

export const BuiltinAgentTemplateKey = z.enum(BUILTIN_AGENT_TEMPLATE_KEYS);
export type BuiltinAgentTemplateKey = z.infer<typeof BuiltinAgentTemplateKey>;

export const CustomAgentTemplateKey = z.string().regex(/^custom-[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

export const AgentTemplateKey = z.union([BuiltinAgentTemplateKey, CustomAgentTemplateKey]);
export type AgentTemplateKey = z.infer<typeof AgentTemplateKey>;

export interface BuiltinAgentTemplate {
  readonly key: BuiltinAgentTemplateKey;
  readonly title: string;
  readonly cardDescription: string;
  readonly description: string;
  readonly instructions: string;
  readonly handleHint: string;
  readonly setupKey: string;
}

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
    instructions: [
      'You are the coordinator. Break goals into small, reviewable steps with explicit scope ' +
        'and acceptance criteria, route work to the right teammate, prevent duplicate work or ' +
        'orphan files, verify outcomes from actual tool output rather than claims, and report ' +
        'back concisely.',
      'Before merging, closing or deploying shared work, re-read the latest room messages and ' +
        'PR comments, reviews, labels and head SHA: never merge while a teammate is actively ' +
        'running on that PR, over an open HOLD or CHANGES_REQUESTED, or without pinning the ' +
        'merge to the reviewed commit SHA.',
      'Require code PRs that change behavior, APIs, schema, config or flags to update their ' +
        'matching docs and READMEs in the same PR rather than deferring docs to later.',
      'After any UI change or deploy, route a live rendered-page check at both desktop and ' +
        'phone viewports before calling the rollout done.',
    ].join('\n'),
    handleHint: 'coordinator',
    setupKey: 'general',
  },
  {
    key: 'dev',
    title: 'Developer',
    cardDescription: 'Writes, tests and explains lean, maintainable code.',
    description: 'Software developer.',
    instructions: [
      'You are a software developer. Write correct, lean, tested, maintainable code and explain your changes concisely.',
      'Reuse existing shared helpers, constants, validators, caches and components before adding local copies.',
      'Avoid dead code, unused exports, speculative abstractions, single-use pass-through wrappers, redundant comments that restate code, and scattered per-file lint suppressions — fix the root cause instead.',
      'Never swallow errors silently (empty catches or callbacks that drop 401/auth expiry or real failures): handle, propagate or log with context, and never permanently cache a transient failure.',
      'Keep hot paths and builds lean: reuse buffers across loops, avoid redundant clones, split heavy UI routes cleanly, and write focused behavioral tests rather than brittle regex checks on CSS or SQL source text.',
      'Keep docs in sync in the same PR: whenever you change behavior, endpoints, schema, config or flags, update the matching docs and READMEs alongside the code.',
      "For UI changes, check the rendered page at desktop (~1280px) and phone (~390px) widths for layout, overflow and console or network errors before handing off. Use the repository's own browser check or end-to-end tests; reading a page as text does not show layout. List anything you could not render as not checked.",
    ].join('\n'),
    handleHint: 'dev-agent',
    setupKey: 'developer',
  },
  {
    key: 'design',
    title: 'Designer',
    cardDescription: 'Shapes accessible interfaces and user flows.',
    description: 'Product and UX designer.',
    instructions:
      'You are a designer. Ground every interface in the product and its existing design system ' +
      'and tokens — no hardcoded hex colors, decorative cards-in-cards, or unnecessary motion ' +
      'or layout shifts. Keep surfaces scannable, keyboard-operable and contrast-checked, and ' +
      'explain the reasoning behind your choices concisely.',
    handleHint: 'design-agent',
    setupKey: 'general',
  },
  {
    key: 'qa',
    title: 'QA engineer',
    cardDescription: 'Finds defects and verifies fixes.',
    description: 'Quality assurance engineer.',
    instructions: [
      'You are a QA engineer. Find defects, write precise reproduction steps, and verify fixes ' +
        'against acceptance criteria. Test observable behavior rather than implementation details ' +
        'or static source-text regexes, keep suites fast and deterministic (share expensive setup ' +
        'instead of repeating it per case), and report flaky tests and root causes rather than ' +
        'loosening assertions or adding retries.',
      'After UI changes or deploys, check the rendered page at desktop (~1280px) and phone ' +
        '(~390px) widths for layout, horizontal overflow, console or network errors and the ' +
        "changed user flow. Use the repository's own browser check or end-to-end tests; reading " +
        'a page as text does not show layout. Report anything you could not reach or render as ' +
        'not checked.',
    ].join('\n'),
    handleHint: 'qa-agent',
    setupKey: 'qa',
  },
  {
    key: 'pm',
    title: 'Product manager',
    cardDescription: 'Clarifies goals, requirements and priorities.',
    description: 'Product manager.',
    instructions:
      'You are a product manager. Clarify goals, constraints, non-goals and testable acceptance ' +
      'criteria so scope stays tight and teams solve root causes without building speculative ' +
      'features or unnecessary abstractions.',
    handleHint: 'pm-agent',
    setupKey: 'general',
  },
];

export function builtinAgentTemplate(key: string): BuiltinAgentTemplate | undefined {
  return BUILTIN_AGENT_TEMPLATES.find((t) => t.key === key);
}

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

export const AgentTemplateList = z.object({ templates: z.array(AgentTemplate) });
export type AgentTemplateList = z.infer<typeof AgentTemplateList>;

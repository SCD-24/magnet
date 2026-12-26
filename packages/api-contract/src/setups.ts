import { z } from 'zod';
import { AGENT_TOOLS_MAX_TOOLS, AGENT_TOOLS_MAX_VERSION, AgentToolGrant } from './agent-tools.js';
import { ENGINEERING_SKILL_KEYS } from './builtin-skills/engineering-skill.js';
import { Zod3Int } from './errors.js';
import { PLAN_ACTION_NAMES, PLAN_TOOL_ID, PLAN_TOOL_VERSION } from './plan.js';

export const GENERAL_SETUP_KEY = 'general';
export const DEVELOPER_SETUP_KEY = 'developer';
export const SETUP_KEY_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const MAX_SAVED_SETUPS = 20;
export const SETUP_TITLE_MAX = 80;
export const SETUP_DESCRIPTION_MAX = 300;
export const SETUP_SKILLS_MAX = 48;
export const SETUP_TOOLS_MAX = AGENT_TOOLS_MAX_TOOLS;

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const CustomSetupKey = z.string().regex(/^custom-[0-7][0-9a-hjkmnp-tv-z]{25}$/);

export const SETUP_ONLY_TOOL_IDS = ['plan'] as const;

export function isSetupOnlyTool(id: string): boolean {
  return (SETUP_ONLY_TOOL_IDS as readonly string[]).includes(id);
}

export interface BuiltinSetup {
  readonly key: string;
  readonly title: string;
  readonly description: string;
  readonly tools: 'user-defaults' | readonly AgentToolGrant[];
  readonly skills: readonly string[];
  readonly settings: { readonly subAgents: boolean };
  readonly listed: 'always' | 'flag';
}

export const BUILTIN_SETUPS: readonly BuiltinSetup[] = [
  {
    key: GENERAL_SETUP_KEY,
    title: 'General',
    description: 'Your default tools for new agents.',
    tools: 'user-defaults',
    skills: [],
    settings: { subAgents: true },
    listed: 'always',
  },
  {
    key: DEVELOPER_SETUP_KEY,
    title: 'Developer',
    description: 'Plans, builds, reviews and ships code changes in a repository.',
    tools: [
      {
        tool_id: 'computer',
        version: 1,
        actions: [
          'exec',
          'run_job',
          'list_programs',
          'program_logs',
          'wake_when',
          'screenshot',
          'read_page',
        ],
      },
      {
        tool_id: 'files',
        version: 1,
        actions: [
          'read',
          'view',
          'write',
          'list',
          'delete',
          'grep',
          'glob',
          'edit',
          'move',
          'delete_folder',
        ],
      },
      { tool_id: 'skills', version: 1, actions: ['read'] },
      { tool_id: PLAN_TOOL_ID, version: PLAN_TOOL_VERSION, actions: [...PLAN_ACTION_NAMES] },
    ],
    skills: [
      'dev-workflow',
      'dev-after-pr',
      'dev-setup',
      'dev-map',
      'dev-plan',
      'dev-implement',
      'dev-tests',
      'dev-review',
      'dev-debug',
      'dev-standards',
      'dev-test-health',
      'dev-frontend-design',
      ...ENGINEERING_SKILL_KEYS,
    ],
    settings: { subAgents: true },
    listed: 'flag',
  },
  {
    key: 'qa',
    title: 'QA',
    description: 'Sets up a repository, maps it and runs its checks.',
    tools: [
      {
        tool_id: 'computer',
        version: 1,
        actions: [
          'exec',
          'run_job',
          'list_programs',
          'program_logs',
          'wake_when',
          'screenshot',
          'read_page',
        ],
      },
      { tool_id: 'files', version: 1, actions: ['read', 'list', 'grep', 'glob', 'write', 'edit'] },
      { tool_id: 'skills', version: 1, actions: ['read'] },
      {
        tool_id: PLAN_TOOL_ID,
        version: PLAN_TOOL_VERSION,
        actions: ['show', 'note', 'decision', 'map'],
      },
    ],
    skills: [
      'dev-setup',
      'dev-map',
      'dev-tests',
      'dev-debug',
      'dev-test-health',
      'test-builders',
      'fakes',
      'test-selection',
      'test-levels',
      'tests-when-behaviour-changes',
    ],
    settings: { subAgents: true },
    listed: 'flag',
  },
];

export function builtinSetup(key: string): BuiltinSetup | undefined {
  return BUILTIN_SETUPS.find((s) => s.key === key);
}

export const SetupAddition = z.object({
  tool_id: z.string().min(1),
  actions: z.array(z.string()).min(1),
});
export type SetupAddition = z.infer<typeof SetupAddition>;

export const SetupItem = z.object({
  key: z.string(),
  builtin: z.boolean(),
  title: z.string(),
  description: z.string(),
  tools: z.array(AgentToolGrant),
  skills: z.array(z.string()),
  subAgents: z.boolean(),
  adds: z.array(SetupAddition),
});
export type SetupItem = z.infer<typeof SetupItem>;

export const SetupList = z.object({ setups: z.array(SetupItem) });
export type SetupList = z.infer<typeof SetupList>;

export const SaveSetupBody = z
  .object({
    title: z.string().min(1).max(SETUP_TITLE_MAX),
    description: z.string().max(SETUP_DESCRIPTION_MAX),
    fromAgent: z.string().regex(ULID),
  })
  .strict();
export type SaveSetupBody = z.infer<typeof SaveSetupBody>;

export const PutAgentSetup = z
  .object({
    key: z.string().regex(SETUP_KEY_PATTERN),
    expected_version: Zod3Int.min(1).max(AGENT_TOOLS_MAX_VERSION),
  })
  .strict();
export type PutAgentSetup = z.infer<typeof PutAgentSetup>;

export const AgentSetupState = z.object({
  key: z.string().nullable(),
  title: z.string(),
  subAgents: z.boolean(),
  added: z.array(SetupAddition),
  pendingSkills: z.array(z.string()),
  staleSkills: z.array(z.string()).optional(),
  definitionVersion: z.number().int().min(1),
});
export type AgentSetupState = z.infer<typeof AgentSetupState>;

export const SetupPreview = z.object({
  key: z.string(),
  adds: z.array(SetupAddition),
  removes: z.array(SetupAddition),
  skillsOn: z.array(z.string()),
  skillsOff: z.array(z.string()),
  subAgents: z.boolean(),
  definitionVersion: z.number().int().min(1),
});
export type SetupPreview = z.infer<typeof SetupPreview>;

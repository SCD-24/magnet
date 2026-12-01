/**
 * Setups: a bundle of tool actions, skills and settings an agent is set up with. Built-in setups
 * are defined here; a user may also save custom setups (`custom-<lowercase ulid>`) from an agent.
 */
import { z } from 'zod';
import { AGENT_TOOLS_MAX_TOOLS, AGENT_TOOLS_MAX_VERSION, AgentToolGrant } from './agent-tools.js';
import { ENGINEERING_SKILL_KEYS } from './builtin-skills/engineering-skill.js';
import { Zod3Int } from './errors.js';
import { PLAN_ACTION_NAMES, PLAN_TOOL_ID, PLAN_TOOL_VERSION } from './plan.js';

/** Key of the General setup: the caller's new-agent tool defaults. */
export const GENERAL_SETUP_KEY = 'general';
/** Key of the Developer setup: an agent that plans, builds, reviews and ships code changes. */
export const DEVELOPER_SETUP_KEY = 'developer';
/** Shape of any setup key, built-in or custom. */
export const SETUP_KEY_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
/** Most custom setups one user may keep. */
export const MAX_SAVED_SETUPS = 20;
/** Longest setup title. */
export const SETUP_TITLE_MAX = 80;
/** Longest setup description (may be empty). */
export const SETUP_DESCRIPTION_MAX = 300;
/** Most skills one setup may list (the runtime.user_setup CHECK holds the same number). */
export const SETUP_SKILLS_MAX = 48;
/**
 * Most tool grants one setup may hold: as many as one agent can be granted (the runtime.user_setup
 * CHECK holds the same number).
 */
export const SETUP_TOOLS_MAX = AGENT_TOOLS_MAX_TOOLS;

/** Crockford base32 ULID; the first char is 0-7 because a ULID is 128 bits. */
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** A custom setup key: `custom-` and a lowercase ULID, so it fits SETUP_KEY_PATTERN. */
export const CustomSetupKey = z.string().regex(/^custom-[0-7][0-9a-hjkmnp-tv-z]{25}$/);

/**
 * First-party tools an agent gets only from a setup or a hand-made grant: never a new-agent
 * default, never listed as 'Not available', and behind the NATIVE_DEVELOPMENT flag for new grants.
 * work_item is not here: it is a new-agent default (ADR 0003, WP6). ask_user is not here either:
 * it is opt-in (a user switches it on per agent or for new agents) but not behind the flag (#958).
 */
export const SETUP_ONLY_TOOL_IDS = ['plan'] as const;

/**
 * Whether a tool id is a setup-only first-party tool.
 * @param id - a tool id.
 * @returns true for an id in {@link SETUP_ONLY_TOOL_IDS}.
 */
export function isSetupOnlyTool(id: string): boolean {
  return (SETUP_ONLY_TOOL_IDS as readonly string[]).includes(id);
}

/** One built-in setup definition. */
export interface BuiltinSetup {
  readonly key: string;
  readonly title: string;
  readonly description: string;
  /**
   * The tool grants it sets; 'user-defaults' means the caller's new-agent tool defaults. A grant
   * list adds the listed actions an agent lacks.
   */
  readonly tools: 'user-defaults' | readonly AgentToolGrant[];
  /** Keys of the skills it enables. */
  readonly skills: readonly string[];
  readonly settings: { readonly subAgents: boolean };
  /** 'flag' = listed only while the platform-api deployment flag NATIVE_DEVELOPMENT is on. */
  readonly listed: 'always' | 'flag';
}

/** The built-in setups, in list order. */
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
        actions: ['exec', 'run_job', 'list_programs', 'program_logs', 'wake_when', 'screenshot'],
      },
      {
        tool_id: 'files',
        version: 1,
        actions: ['read', 'view', 'write', 'list', 'delete', 'grep', 'glob', 'edit'],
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
        actions: ['exec', 'run_job', 'list_programs', 'program_logs', 'wake_when'],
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

/**
 * The built-in setup with a key.
 * @param key - a built-in setup key.
 * @returns its definition, or undefined for any other string.
 */
export function builtinSetup(key: string): BuiltinSetup | undefined {
  return BUILTIN_SETUPS.find((s) => s.key === key);
}

/** One tool's actions a setup added. */
export const SetupAddition = z.object({
  tool_id: z.string().min(1),
  actions: z.array(z.string()).min(1),
});
/** Inferred type of {@link SetupAddition}. */
export type SetupAddition = z.infer<typeof SetupAddition>;

/**
 * One setup as the API lists it. For General, `tools` is the caller's new-agent tool defaults;
 * `adds` is what the setup adds over those defaults ([] for General).
 */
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
/** Inferred type of {@link SetupItem}. */
export type SetupItem = z.infer<typeof SetupItem>;

/** The setups the caller may choose from. */
export const SetupList = z.object({ setups: z.array(SetupItem) });
/** Inferred type of {@link SetupList}. */
export type SetupList = z.infer<typeof SetupList>;

/**
 * Body that saves a custom setup. The server snapshots agent `fromAgent`'s current tools, enabled
 * agent-level skills and sub-agent setting.
 */
export const SaveSetupBody = z
  .object({
    title: z.string().min(1).max(SETUP_TITLE_MAX),
    description: z.string().max(SETUP_DESCRIPTION_MAX),
    fromAgent: z.string().regex(ULID),
  })
  .strict();
/** Inferred type of {@link SaveSetupBody}. */
export type SaveSetupBody = z.infer<typeof SaveSetupBody>;

/** Body that applies a setup to an agent at its active definition version. */
export const PutAgentSetup = z
  .object({
    key: z.string().regex(SETUP_KEY_PATTERN),
    expected_version: Zod3Int.min(1).max(AGENT_TOOLS_MAX_VERSION),
  })
  .strict();
/** Inferred type of {@link PutAgentSetup}. */
export type PutAgentSetup = z.infer<typeof PutAgentSetup>;

/**
 * An agent's setup. `key` null means General (no setup recorded). `pendingSkills` lists skills of
 * the active setup that have no agent row yet: the skill-row write after a create or apply did
 * not land, and the agent page offers Re-apply. `staleSkills` lists skills switched on by a setup
 * that is no longer the agent's; with `key` null removing the setup clears them, otherwise
 * re-applying the recorded setup does (optional so older mocks parse).
 */
export const AgentSetupState = z.object({
  key: z.string().nullable(),
  title: z.string(),
  subAgents: z.boolean(),
  added: z.array(SetupAddition),
  pendingSkills: z.array(z.string()),
  staleSkills: z.array(z.string()).optional(),
  definitionVersion: z.number().int().min(1),
});
/** Inferred type of {@link AgentSetupState}. */
export type AgentSetupState = z.infer<typeof AgentSetupState>;

/** What applying setup `key` to an agent would change. */
export const SetupPreview = z.object({
  key: z.string(),
  adds: z.array(SetupAddition),
  removes: z.array(SetupAddition),
  skillsOn: z.array(z.string()),
  skillsOff: z.array(z.string()),
  subAgents: z.boolean(),
  definitionVersion: z.number().int().min(1),
});
/** Inferred type of {@link SetupPreview}. */
export type SetupPreview = z.infer<typeof SetupPreview>;

import { z } from 'zod';

import { AGENT_MESSAGE_TOOL_REF } from './agent-message.js';
import { DELEGATE_TOOL_REF } from './delegation.js';

export const SPAWN_SUBAGENT_TOOL_REF = 'magnet.spawn_subagent';
export const SPAWN_SUBAGENT_TOOL_NAME = 'spawn_subagent';
export const SPAWN_SUBAGENT_ACTION_KIND = 8;
export const MAX_SUB_AGENT_NAME_LENGTH = 80;
export const MAX_SUB_AGENT_BRIEF_LENGTH = 8000;
export const MAX_SUB_AGENT_KEY_LENGTH = 200;
export const MAX_SUB_AGENT_LIST_ITEMS = 100;
export const PRELOAD_SKILLS_MAX_CHARS = 48_000;

export const REVIEWER_NAME = 'reviewer';
export const REVIEW_SKILL_KEY = 'dev-review';
export const REVIEWER_TOOL_ACTIONS: readonly {
  readonly tool_id: string;
  readonly actions: readonly string[];
}[] = [
  { tool_id: 'files', actions: ['read', 'list', 'grep', 'glob'] },
  { tool_id: 'computer', actions: ['exec'] },
  { tool_id: 'skills', actions: ['read'] },
  { tool_id: 'plan', actions: ['show', 'record_review'] },
];

export const SUB_AGENT_NAME_RULE =
  'name must be one line of letters, digits, spaces, "_", "-" or "."';

const NAME_PATTERN = /^[\p{L}\p{M}\p{N} _.-]+$/u;

const PLAN_ID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const PLAN_TASK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const NEVER_GRANTABLE_TO_SUB_AGENTS: readonly string[] = [
  'secrets:*',
  'routines:*',
  'skills:propose',
  'rooms:post',
  'computer:exec_root',
  'computer:install_packages',
  'plan:create',
  'plan:update',
  'plan:verify',
  'plan:review',
  'plan:finding',
  'plan:checks',
  'plan:ship',
  'plan:state',
  'work_item:*',
  'ask_user:*',
  'decision:*',
  DELEGATE_TOOL_REF,
  AGENT_MESSAGE_TOOL_REF,
];

export function neverGrantableToSubAgents(toolId: string, action: string): boolean {
  return NEVER_GRANTABLE_TO_SUB_AGENTS.some((entry) => {
    if (entry === toolId) return true;
    const colon = entry.indexOf(':');
    if (colon < 0 || entry.slice(0, colon) !== toolId) return false;
    const listed = entry.slice(colon + 1);
    return listed === '*' || listed === action;
  });
}

const MAX_SPAWN_REPO_LENGTH = 1024;
const SPAWN_REPO_PREFIX = '~/';
const SPAWN_REPO_FORBIDDEN = /[\\\s\p{Cc}:,]/u;

const SPAWN_REPO_RULE = `repo must start with ~/ and name folders joined by single "/", none of them empty, "." or "..", with no backslash, whitespace, control character, ":" or ",", at most ${MAX_SPAWN_REPO_LENGTH} bytes`;

export function isSpawnRepo(value: string): boolean {
  if (
    !value.startsWith(SPAWN_REPO_PREFIX) ||
    new TextEncoder().encode(value).length > MAX_SPAWN_REPO_LENGTH
  )
    return false;
  if (SPAWN_REPO_FORBIDDEN.test(value)) return false;
  const segments = value.slice(SPAWN_REPO_PREFIX.length).split('/');
  return segments.every((s) => s !== '' && s !== '.' && s !== '..');
}

export function effectiveIsolation(call: {
  repo?: string;
  isolation?: 'workspace' | 'none';
}): 'workspace' | 'none' {
  if (call.isolation !== undefined) return call.isolation;
  return call.repo !== undefined ? 'workspace' : 'none';
}

const keySchema = z.string().trim().min(1).max(MAX_SUB_AGENT_KEY_LENGTH);

export const spawnToolGrantSchema = z.object({
  tool_id: keySchema,
  actions: z.array(keySchema).min(1).max(MAX_SUB_AGENT_LIST_ITEMS),
});

export const spawnToolInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(MAX_SUB_AGENT_NAME_LENGTH)
      .regex(NAME_PATTERN, SUB_AGENT_NAME_RULE),
    brief: z.string().trim().min(1).max(MAX_SUB_AGENT_BRIEF_LENGTH),
    tools: z.array(spawnToolGrantSchema).max(MAX_SUB_AGENT_LIST_ITEMS).optional(),
    skills: z.array(keySchema).max(MAX_SUB_AGENT_LIST_ITEMS).optional(),
    isolation: z.enum(['workspace', 'none']).optional(),
    complexity: z.enum(['low', 'medium', 'high']).optional(),
    plan_task: z
      .object({
        plan: z.string().regex(PLAN_ID_PATTERN),
        task: z.string().regex(PLAN_TASK_ID_PATTERN),
      })
      .strict()
      .optional(),
    preload_skills: z.boolean().optional(),
    repo: z.string().refine(isSpawnRepo, SPAWN_REPO_RULE).optional(),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    (v.tools ?? []).forEach((t, i) => {
      if (seen.has(t.tool_id)) {
        ctx.addIssue({ code: 'custom', message: 'duplicate tool entry', path: ['tools', i] });
      }
      seen.add(t.tool_id);
      if (new Set(t.actions).size !== t.actions.length) {
        ctx.addIssue({
          code: 'custom',
          message: 'duplicate action',
          path: ['tools', i, 'actions'],
        });
      }
    });
  });

export type SpawnToolGrant = z.infer<typeof spawnToolGrantSchema>;

export type SpawnToolRequest = z.infer<typeof spawnToolInputSchema>;

export type SpawnToolInput = SpawnToolRequest & { tools: SpawnToolGrant[]; skills: string[] };

export const SPAWN_SUBAGENT_TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
      description: `Short name of the sub-agent: one line of letters, digits, spaces, "_", "-" or ".", at most ${MAX_SUB_AGENT_NAME_LENGTH} characters.`,
    },
    brief: {
      type: 'string',
      description:
        'Complete instructions: the goal, the exact paths or URLs, what to return and in what form, and what not to change. The sub-agent starts with nothing but this and its skills.',
    },
    tools: {
      type: 'array',
      description:
        'Optional. Tools and actions the sub-agent may use, only ones you currently have. Leave it out to give the sub-agent every tool of yours that a sub-agent may hold; list tools only to narrow that.',
      items: {
        type: 'object',
        properties: {
          tool_id: { type: 'string' },
          actions: { type: 'array', items: { type: 'string' } },
        },
        required: ['tool_id', 'actions'],
        additionalProperties: false,
      },
    },
    skills: {
      type: 'array',
      description:
        'Optional. Keys of your enabled skills to give the sub-agent; leave it out to give it every skill of yours that its tools support. It can read every skill you give it; you do not need to grant it the skills tool for that.',
      items: { type: 'string' },
    },
    complexity: {
      type: 'string',
      enum: ['low', 'medium', 'high'],
      description: 'Optional hint of how hard the sub-agent task is: low, medium or high.',
    },
    plan_task: {
      type: 'object',
      properties: {
        plan: { type: 'string' },
        task: { type: 'string' },
      },
      required: ['plan', 'task'],
      additionalProperties: false,
      description:
        'Only when the sub-agent builds one task of your plan: the plan id and the task id. It can then read that task, mark it started or blocked and write notes on the plan.',
    },
    preload_skills: {
      type: 'boolean',
      description:
        "Set true to put the full text of the skills you grant into the sub-agent's first prompt, so it does not spend rounds loading them. At most 48,000 characters in total; skills beyond that are listed and loaded as usual.",
    },
  },
  required: ['name', 'brief'],
  additionalProperties: false,
} as const;

export const SPAWN_SUBAGENT_WORKSPACE_INPUT_SCHEMA = {
  ...SPAWN_SUBAGENT_TOOL_INPUT_SCHEMA,
  properties: {
    ...SPAWN_SUBAGENT_TOOL_INPUT_SCHEMA.properties,
    repo: {
      type: 'string',
      description:
        'Only when the sub-agent changes files of a git repository in your home: its path, starting with ~/. The sub-agent then works in a git worktree of its own on its own branch, so sub-agents that run side by side never write the same files.',
    },
    isolation: {
      type: 'string',
      enum: ['workspace', 'none'],
      description:
        'workspace gives the sub-agent a folder of its own (the default when repo is given). none makes it share your files: use it only for one sub-agent at a time.',
    },
  },
} as const;

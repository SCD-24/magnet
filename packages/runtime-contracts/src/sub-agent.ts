import { z } from 'zod';

import { AGENT_MESSAGE_TOOL_REF } from './agent-message.js';
import { DELEGATE_TOOL_REF } from './delegation.js';
import type { TaskWorkflowInput } from './index.js';
import type { OriginEntry } from './provenance.js';
import type { JsonValue } from './step-state.js';
import type {
  MergeSubAgentWorkspacesInput,
  MergeSubAgentWorkspacesResult,
  PrepareSubAgentWorkspaceInput,
  PrepareSubAgentWorkspaceResult,
} from './sub-agent-workspace.js';

/** Tool ref of the built-in spawn_subagent tool (the Guard rule scope and `tool_ref`). */
export const SPAWN_SUBAGENT_TOOL_REF = 'magnet.spawn_subagent';
/** Model-facing name of the built-in spawn_subagent tool. */
export const SPAWN_SUBAGENT_TOOL_NAME = 'spawn_subagent';
/** Guard ActionKind SPAWN_SUBAGENT numeric value (local constant until the stubs carry it). */
export const SPAWN_SUBAGENT_ACTION_KIND = 8;
/** Max length of a sub-agent name. */
export const MAX_SUB_AGENT_NAME_LENGTH = 80;
/** Max length of a sub-agent brief. */
export const MAX_SUB_AGENT_BRIEF_LENGTH = 8000;
/** Max length of a tool id, action or skill key. */
export const MAX_SUB_AGENT_KEY_LENGTH = 200;
/** Max entries of the tools and skills lists. */
export const MAX_SUB_AGENT_LIST_ITEMS = 100;
/** Max total characters of skill text put into a sub-agent's first prompt by `preload_skills`. */
export const PRELOAD_SKILLS_MAX_CHARS = 48_000;

/** Name of the reviewer sub-agent the runtime starts for a plan review. */
export const REVIEWER_NAME = 'reviewer';
/**
 * The built-in skill a reviewer gets when the agent has it. The key is reserved since set B-1
 * and its text arrives in set B-4.
 */
export const REVIEW_SKILL_KEY = 'dev-review';
/**
 * The tools and actions a reviewer sub-agent is granted. Mirrors `REVIEWER_REFS` of
 * `services/policy-guard/src/eval/reviewer.rs`; the Guard, not this list, is what limits a
 * reviewer.
 */
export const REVIEWER_TOOL_ACTIONS: readonly {
  readonly tool_id: string;
  readonly actions: readonly string[];
}[] = [
  { tool_id: 'files', actions: ['read', 'list', 'grep', 'glob'] },
  { tool_id: 'computer', actions: ['exec'] },
  { tool_id: 'skills', actions: ['read'] },
  { tool_id: 'plan', actions: ['show', 'record_review'] },
];

/** The allowed form of a sub-agent name, as told to the model on a refused name. */
export const SUB_AGENT_NAME_RULE =
  'name must be one line of letters, digits, spaces, "_", "-" or "."';

// The name is model-written and is later shown to the parent model outside the untrusted
// envelope, so it may not carry a line break, markup or quotes. Letters and digits of any
// script are allowed, so a name such as "Büro-Recherche" passes.
const NAME_PATTERN = /^[\p{L}\p{M}\p{N} _.-]+$/u;

/** A plan id (a ULID); equals `PLAN_ID_PATTERN` of `packages/api-contract/src/plan.ts`. */
const PLAN_ID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** A plan task id; equals `PLAN_TASK_ID_PATTERN` of `packages/api-contract/src/plan.ts`. */
const PLAN_TASK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * What a sub-agent can never be granted, whatever its parent holds. An entry is
 * `tool_id:action`, `tool_id:*` (every action) or a bare tool ref. Mirrors the Guard's
 * `NEVER_GRANTABLE_TO_SUB_AGENTS` in `services/policy-guard/src/config.rs`, which enforces it,
 * and must change with it: this copy only keeps the model from being offered a grant the
 * Guard always refuses.
 */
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
  DELEGATE_TOOL_REF,
  AGENT_MESSAGE_TOOL_REF,
];

/**
 * Whether a sub-agent can never be granted `toolId`'s `action`, as the Guard decides it
 * (`never_grantable` in `services/policy-guard/src/eval/spawn.rs`), so callers do not offer it.
 * @param toolId - the bare tool id such as `computer`, or a bare tool ref.
 * @param action - the tool's action.
 * @returns true when {@link NEVER_GRANTABLE_TO_SUB_AGENTS} lists the pair, the whole tool or the ref.
 */
export function neverGrantableToSubAgents(toolId: string, action: string): boolean {
  return NEVER_GRANTABLE_TO_SUB_AGENTS.some((entry) => {
    if (entry === toolId) return true;
    const colon = entry.indexOf(':');
    if (colon < 0 || entry.slice(0, colon) !== toolId) return false;
    const listed = entry.slice(colon + 1);
    return listed === '*' || listed === action;
  });
}

/** Max length in UTF-8 bytes of a spawn's `repo`, the leading `~/` included. */
const MAX_SPAWN_REPO_LENGTH = 1024;
const SPAWN_REPO_PREFIX = '~/';
// A backslash, any whitespace, a control character, ":" or ",".
const SPAWN_REPO_FORBIDDEN = /[\\\s\p{Cc}:,]/u;

/** The allowed form of a spawn's `repo`, as told to the model on a refused one. */
const SPAWN_REPO_RULE = `repo must start with ~/ and name folders joined by single "/", none of them empty, "." or "..", with no backslash, whitespace, control character, ":" or ",", at most ${MAX_SPAWN_REPO_LENGTH} bytes`;

/**
 * Whether `value` is a valid spawn `repo`: `~/` then one or more segments joined by single `/`,
 * none empty, `.` or `..`, no backslash, whitespace, control character, `:` or `,`, at most 1024
 * bytes (UTF-8) in all. Same rule as the Guard's spawn_repo_ok and the VM daemon's repo_rel
 * (`services/vm-daemon/src/desktop/workspace_target.rs`).
 * @param value - the model-written repo path.
 * @returns true when the path follows the rule.
 */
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

/**
 * The isolation a spawn gets: `isolation` when given, else `workspace` when `repo` is given,
 * else `none`.
 * @param call - the spawn's `repo` and `isolation`.
 * @returns the effective isolation.
 */
export function effectiveIsolation(call: {
  repo?: string;
  isolation?: 'workspace' | 'none';
}): 'workspace' | 'none' {
  if (call.isolation !== undefined) return call.isolation;
  return call.repo !== undefined ? 'workspace' : 'none';
}

const keySchema = z.string().trim().min(1).max(MAX_SUB_AGENT_KEY_LENGTH);

/** One tool the parent grants a sub-agent, with the actions allowed. */
export const spawnToolGrantSchema = z.object({
  tool_id: keySchema,
  actions: z.array(keySchema).min(1).max(MAX_SUB_AGENT_LIST_ITEMS),
});

/** Zod schema of the spawn_subagent tool input as written by the model (untrusted). */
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

/** One tool grant: a tool id and the actions allowed on it. */
export type SpawnToolGrant = z.infer<typeof spawnToolGrantSchema>;

/** Parsed spawn_subagent tool input as the model wrote it: `tools` and `skills` may be absent. */
export type SpawnToolRequest = z.infer<typeof spawnToolInputSchema>;

/** The resolved spawn call agent-runtime works with: `tools` and `skills` always present. */
export type SpawnToolInput = SpawnToolRequest & { tools: SpawnToolGrant[]; skills: string[] };

/** JSON Schema of the spawn_subagent tool input, exposed to the model. */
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

/**
 * JSON Schema of the spawn_subagent tool input when working folders are available: the schema
 * above plus `repo` and `isolation`.
 */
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

/** A spawn_subagent call the worker hands to the task workflow. */
export interface SpawnCall {
  toolUseId: string;
  /** ULID: the Guard request id and the spawn idempotency key; stable across retries. */
  requestId: string;
  /** The model-written tool input; validated by the prepareSubAgent activity. */
  input: { [key: string]: JsonValue };
  taint?: string[];
  origin?: OriginEntry[];
  /**
   * Set only by the worker's plan executor after the store accepted a review request; never read
   * from model input. The runtime then builds the name, brief, tools and skills itself and
   * ignores `input`.
   */
  review?: { reviewId: string };
  /**
   * A worker-executed plan action the runtime finishes by running a check run or a gate; never a
   * sub-agent. Set only by the worker's plan executor; a call never carries both marks.
   */
  planRun?: { runId: string };
}

/** Input of the prepareSubAgent activity. */
export interface PrepareSubAgentInput {
  userId: string;
  /** The parent's task. */
  taskId: string;
  parentAgentId: string;
  definitionVersion: string;
  requestId: string;
  input: unknown;
  taint?: string[];
  origin?: OriginEntry[];
  threadId?: string;
  /** True when the parent task runs with no user present; the sub-agent then does too. */
  unattended?: boolean;
  /**
   * Set only by the worker's plan executor after the store accepted a review request; never read
   * from model input. The runtime then builds the name, brief, tools and skills itself and
   * ignores `input`.
   */
  review?: { reviewId: string };
}

/** How a sub-agent ended, as seen by its parent workflow. */
export type SubAgentOutcome = 'completed' | 'failed' | 'timed_out';

/** Input of the collectSubAgentResult activity. */
export interface CollectSubAgentResultInput {
  userId: string;
  /** The parent's task. */
  taskId: string;
  parentAgentId: string;
  subAgentId: string;
  childTaskId: string;
  name: string;
  outcome: SubAgentOutcome;
}

/** Result of the collectSubAgentResult activity: the framed tool result for the model. */
export interface CollectSubAgentResultResult {
  content: string;
  isError: boolean;
  taint?: string[];
  origin?: OriginEntry[];
}

/** Input of the endSubAgents activity. */
export interface EndSubAgentsInput {
  userId: string;
  /** The task whose sub-agents (and their descendants) are ended. */
  taskId: string;
}

/** Result of the prepareSubAgent activity. */
export type PrepareSubAgentResult =
  | {
      status: 'started';
      subAgentId: string;
      childTaskId: string;
      name: string;
      childInput: TaskWorkflowInput;
      /**
       * Set when the sub-agent gets a folder of its own that is not made yet: the workflow then
       * calls prepareSubAgentWorkspace before it starts the child.
       */
      workspace?: 'pending';
    }
  | { status: 'awaiting_approval'; approvalId: string }
  | { status: 'rejected'; error: string };

/** The sub-agent activities of agent-runtime; all optional until it wires sub-agents. */
export interface SubAgentActivities {
  /** Callers must not call it when unset. */
  prepareSubAgent?(input: PrepareSubAgentInput): Promise<PrepareSubAgentResult>;
  /** Collects a finished sub-agent's result. */
  collectSubAgentResult?(input: CollectSubAgentResultInput): Promise<CollectSubAgentResultResult>;
  /** Ends a task's running sub-agents. */
  endSubAgents?(input: EndSubAgentsInput): Promise<void>;
  /** Makes a sub-agent's own working folder before its child starts. */
  prepareSubAgentWorkspace?(
    input: PrepareSubAgentWorkspaceInput,
  ): Promise<PrepareSubAgentWorkspaceResult>;
  /** Merges the branches of a round's finished sub-agents into the plan's branch. */
  mergeSubAgentWorkspaces?(
    input: MergeSubAgentWorkspacesInput,
  ): Promise<MergeSubAgentWorkspacesResult>;
}

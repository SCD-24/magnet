/**
 * Worker-side execution of the `skills` tool. The Guard only decides (skills@ on internal:skills
 * is worker-executed, no dispatch); after an ALLOW the worker reads a skill or files a proposal
 * here, always scoped to the calling agent and its user. A read returns the user's own
 * instruction, so it is not tainted; a filing only answers a fixed text.
 */
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import { NATIVE_DEVELOPMENT_SKILL_KEYS, skillRequirementKey } from '@magnet/api-contract/skills';
import { fileProposal, skillBaseHash, skillInstructions, withUserContext } from '@magnet/db';
import type { ModelBlock } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { inputProblem } from '../activities/arguments.js';

/** Tool ref prefix of the first-party `skills` tool. */
export const SKILLS_TOOL_PREFIX = 'skills@';
/** The error code of a key that is unknown or switched off for the calling agent. */
export const UNKNOWN_SKILL = 'unknown_skill';
/** Tool error when the skill store could not be read. */
export const SKILLS_FAILED_TEXT = 'skills_failed: the skills store is unavailable, try again later';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown skills action';
/** Tool error when a sub-agent names a skill its parent did not grant it. */
export const SKILL_NOT_GRANTED_TEXT =
  'skill_not_granted: you were not granted that skill; use only the skills listed for you';
/** The input field that carries the skill key, per action. */
const KEY_FIELD: Record<string, string> = { read: 'name', propose: 'key' };
/** The only role granted to read skills and file proposals for the worker; transaction-local. */
export const SKILLS_ROLE_SQL = 'SET LOCAL ROLE agent_worker_skills';
/** Tool result of a filed proposal: the agent does not wait for the user's review. */
export const PROPOSAL_FILED_TEXT =
  'Filed for the user to review. Do not wait for an answer; continue the task.';
/**
 * Pending proposals one agent may have; enforced by runtime.file_skill_proposal. While
 * NATIVE_DEVELOPMENT is off, pending proposals of its hidden keys do not count for other keys.
 */
const PROPOSAL_CAP = 3;
/** Longest proposed instructions; enforced by runtime.file_skill_proposal and the schema. */
const PROPOSAL_MAX_CHARS = 16000;
/** Tool error when the agent already has {@link PROPOSAL_CAP} pending proposals. */
export const PROPOSAL_CAP_TEXT = `You already have ${PROPOSAL_CAP} proposals waiting. Wait for the user to review them.`;
/** Tool error when the proposed instructions exceed {@link PROPOSAL_MAX_CHARS}. */
export const PROPOSAL_TOO_LARGE_TEXT = `Your proposal is too long: instructions can be at most ${PROPOSAL_MAX_CHARS} characters.`;
/** Tool error of an update whose key the agent cannot see. */
export const NO_SKILL_TO_UPDATE_TEXT = 'No such skill to update.';
/** Tool error of a proposal in an unattended run: no user is present to review it. */
export const PROPOSE_UNATTENDED_TEXT =
  'skills_unattended: skills cannot be proposed in an unattended run; continue the task without it';
const NO_TASK_TEXT = 'invalid: no task to file the proposal under';
/** Input schema of the propose action, as the api-contract tool seed declares it. */
const PROPOSE_INPUT_SCHEMA = (() => {
  const schema = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'skills')?.schema;
  const actions = schema?.['actions'] as Record<string, { input_schema?: unknown }> | undefined;
  return actions?.['propose']?.input_schema;
})();

/** The skill ceiling of the turn, from trusted step state. */
export interface SkillsScope {
  /**
   * Set only on a sub-agent's turn: the skill keys it was granted. A key outside it is refused
   * here, because the Guard checks the tool ceiling but does not know skill keys.
   */
  grantedSkills?: readonly string[] | undefined;
  /**
   * The tools offered on this step. A skill whose requires are not among their actions reads as
   * unknown; absent, requirements are not checked.
   */
  tools?: readonly { toolId: string; action: string }[] | undefined;
}

/** One skills tool call, with its scope from trusted step state. */
export interface SkillsCall extends SkillsScope {
  pool: pg.Pool;
  userId: string;
  /** The calling agent: opt-outs and skill scopes of this agent apply. */
  agentId: string;
  /** The calling task; a proposal is filed under it. */
  taskId?: string | undefined;
  /** True for a run with no user present; a proposal is refused. */
  unattended?: boolean | undefined;
  /** Taint labels of the current round; any marks a proposal as from outside content. */
  taint?: readonly string[] | undefined;
  /** The NATIVE_DEVELOPMENT flag; off, proposals of its hidden skill keys leave the cap. */
  nativeDevelopment?: boolean | undefined;
  action: string;
  /** Model input, already validated against the action schema. */
  input: Record<string, unknown>;
  logger?: { warn(obj: object, msg: string): void };
}

/** A skills result (JSON-serialisable) or a tool error text. */
export type SkillsOutcome = { ok: true; result: unknown } | { ok: false; text: string };

/** True for a tool ref of the `skills` tool. */
export function isSkillsTool(toolRef: string): boolean {
  return toolRef.startsWith(SKILLS_TOOL_PREFIX);
}

/** The requirement keys of the step's offered tool actions; an empty set when the step has none. */
function grantedActions(call: SkillsCall): ReadonlySet<string> {
  return new Set((call.tools ?? []).map((t) => skillRequirementKey(t.toolId, t.action)));
}

/**
 * Read one skill's instructions in the user's context; null when unknown, switched off for the
 * agent, or requiring a tool action the step does not offer.
 */
function readSkill(call: SkillsCall, key: string): Promise<string | null> {
  return withUserContext(call.pool, call.userId, async (c) => {
    await c.query(SKILLS_ROLE_SQL);
    return skillInstructions(c, call.userId, call.agentId, key, grantedActions(call));
  });
}

/** The validated propose input. */
interface ProposeInput {
  key: string;
  kind: 'new' | 'update';
  name: string;
  description: string;
  instructions: string;
}

/** The tool error for a refusal of runtime.file_skill_proposal. */
const REFUSAL_TEXT = {
  proposal_cap: PROPOSAL_CAP_TEXT,
  proposal_too_large: PROPOSAL_TOO_LARGE_TEXT,
} as const;

/**
 * File one proposal in the user's context as `agent_worker_skills`. An update is based on the
 * instructions the agent sees now, so a key it cannot see is refused before anything is filed.
 */
function fileDraft(call: SkillsCall, taskId: string, draft: ProposeInput) {
  return withUserContext(call.pool, call.userId, async (c): Promise<SkillsOutcome> => {
    await c.query(SKILLS_ROLE_SQL);
    let baseHash: string | null = null;
    if (draft.kind === 'update') {
      const granted = grantedActions(call);
      const current = await skillInstructions(c, call.userId, call.agentId, draft.key, granted);
      if (current === null) return { ok: false, text: NO_SKILL_TO_UPDATE_TEXT };
      baseHash = skillBaseHash(current);
    }
    const fromOutsideContent = (call.taint ?? []).length > 0;
    const res = await fileProposal(c, {
      ...draft,
      agentId: call.agentId,
      taskId,
      baseHash,
      fromOutsideContent,
      uncountedKeys: call.nativeDevelopment === true ? [] : NATIVE_DEVELOPMENT_SKILL_KEYS,
    });
    if (!res.ok) return { ok: false, text: REFUSAL_TEXT[res.reason] };
    return { ok: true, result: { message: PROPOSAL_FILED_TEXT, id: res.id } };
  });
}

/** Refuse a proposal the worker must not file (unattended, no task, bad input), or file it. */
function propose(call: SkillsCall): Promise<SkillsOutcome> {
  if (call.unattended === true)
    return Promise.resolve({ ok: false, text: PROPOSE_UNATTENDED_TEXT });
  if (call.taskId === undefined) return Promise.resolve({ ok: false, text: NO_TASK_TEXT });
  const problem = inputProblem(PROPOSE_INPUT_SCHEMA, call.input);
  if (problem !== undefined) {
    return Promise.resolve({ ok: false, text: `invalid_arguments: ${problem}` });
  }
  return fileDraft(call, call.taskId, call.input as unknown as ProposeInput);
}

/** Read one skill: `{ instructions }`, or `{ error: 'unknown_skill' }`. */
async function read(call: SkillsCall): Promise<SkillsOutcome> {
  const key = call.input['name'];
  if (typeof key !== 'string') return { ok: true, result: { error: UNKNOWN_SKILL } };
  const instructions = await readSkill(call, key);
  return { ok: true, result: instructions === null ? { error: UNKNOWN_SKILL } : { instructions } };
}

/** True when a sub-agent's call names a skill key outside the keys it was granted. */
function outsideGrant(call: SkillsCall): boolean {
  if (call.grantedSkills === undefined) return false;
  const key = call.input[KEY_FIELD[call.action] ?? ''];
  return typeof key !== 'string' || !call.grantedSkills.includes(key);
}

/**
 * Run one ALLOWed skills action as `agent_worker_skills` in the user's row-level-security
 * context. Never throws: a database error comes back as a tool error. On a sub-agent's turn a
 * key it was not granted is refused before anything is read.
 * @param call - action, model input and the trusted scope.
 * @returns for read `{ instructions }` or `{ error: 'unknown_skill' }`; for propose
 *   `{ message, id }`; or a tool error text.
 */
export async function executeSkills(call: SkillsCall): Promise<SkillsOutcome> {
  if (call.action !== 'read' && call.action !== 'propose') {
    return { ok: false, text: UNKNOWN_ACTION_TEXT };
  }
  if (outsideGrant(call)) return { ok: false, text: SKILL_NOT_GRANTED_TEXT };
  try {
    return await (call.action === 'read' ? read(call) : propose(call));
  } catch (err) {
    const reason = err instanceof Error ? err.name : typeof err;
    call.logger?.warn({ agentId: call.agentId, reason }, 'skills.failed');
    return { ok: false, text: SKILLS_FAILED_TEXT };
  }
}

/** The scope and tool use a skills call needs from the step. */
export interface SkillsStep extends SkillsScope {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  taskId?: string | undefined;
  unattended?: boolean | undefined;
  taint?: readonly string[] | undefined;
  nativeDevelopment?: boolean | undefined;
  logger?: { warn(obj: object, msg: string): void } | undefined;
}

/**
 * Run an ALLOWed skills tool use and shape its tool result. The instructions are the user's own
 * text, so they come back as written: neither wrapped as untrusted output nor tainted. A filed
 * proposal answers a fixed text, also untainted.
 * @param step - pool, user, agent, task, unattended flag, taint, the NATIVE_DEVELOPMENT flag and
 *   logger of the step.
 * @param use - the tool use id, its validated input and the tool's action.
 * @returns a tool_result block: the instructions or the filed text, or an error for an unknown
 *   skill, a refused proposal or a failure.
 */
export async function runSkillsCall(
  step: SkillsStep,
  use: { toolUseId: string; input: unknown; action: string },
): Promise<{ result: Extract<ModelBlock, { type: 'tool_result' }> }> {
  const { toolUseId } = use;
  const input = typeof use.input === 'object' && use.input !== null ? use.input : {};
  const { logger, ...scope } = step;
  const res = await executeSkills({
    ...{ ...scope, action: use.action, input: input as Record<string, unknown> },
    ...(logger === undefined ? {} : { logger }),
  });
  const block = { type: 'tool_result' as const, toolUseId };
  if (!res.ok) return { result: { ...block, content: res.text, isError: true } };
  const r = res.result as { instructions?: string; message?: string; error?: string };
  const content = r.instructions ?? r.message;
  if (content === undefined) {
    return { result: { ...block, content: r.error ?? UNKNOWN_SKILL, isError: true } };
  }
  return { result: { ...block, content, isError: false } };
}

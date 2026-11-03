/**
 * Worker-side execution of the `skills` tool. The Guard only decides (skills@ on internal:skills
 * is worker-executed, no dispatch); after an ALLOW the worker reads the skill here, always scoped
 * to the calling agent and its user. The text is the user's own instruction, so it is not tainted.
 */
import { skillInstructions, withUserContext } from '@magnet/db';
import type { ModelBlock } from '@magnet/runtime-contracts';
import type pg from 'pg';

/** Tool ref prefix of the first-party `skills` tool. */
export const SKILLS_TOOL_PREFIX = 'skills@';
/** The error code of a key that is unknown or switched off for the calling agent. */
export const UNKNOWN_SKILL = 'unknown_skill';
/** Tool error when the skill store could not be read. */
export const SKILLS_FAILED_TEXT = 'skills_failed: the skills store is unavailable, try again later';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown skills action';
/** The only role granted to read skills for the worker; transaction-local. */
export const SKILLS_ROLE_SQL = 'SET LOCAL ROLE agent_worker_skills';

/** One skills tool call, with its scope from trusted step state. */
export interface SkillsCall {
  pool: pg.Pool;
  userId: string;
  /** The calling agent: opt-outs of this agent apply. */
  agentId: string;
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

/** Read one skill's instructions in the user's context; null when unknown or opted out. */
function readSkill(call: SkillsCall, key: string): Promise<string | null> {
  return withUserContext(call.pool, call.userId, async (c) => {
    await c.query(SKILLS_ROLE_SQL);
    return skillInstructions(c, call.userId, call.agentId, key);
  });
}

/**
 * Run one ALLOWed skills action as `agent_worker_skills` in the user's row-level-security
 * context. Never throws: a database error comes back as a tool error.
 * @param call - action, model input and the trusted scope.
 * @returns `{ instructions }`, `{ error: 'unknown_skill' }`, or a tool error text.
 */
export async function executeSkills(call: SkillsCall): Promise<SkillsOutcome> {
  if (call.action !== 'read') return { ok: false, text: UNKNOWN_ACTION_TEXT };
  const key = call.input['name'];
  if (typeof key !== 'string') return { ok: true, result: { error: UNKNOWN_SKILL } };
  try {
    const instructions = await readSkill(call, key);
    return {
      ok: true,
      result: instructions === null ? { error: UNKNOWN_SKILL } : { instructions },
    };
  } catch (err) {
    const reason = err instanceof Error ? err.name : typeof err;
    call.logger?.warn({ agentId: call.agentId, reason }, 'skills.failed');
    return { ok: false, text: SKILLS_FAILED_TEXT };
  }
}

/** The scope and tool use a skills read needs from the step. */
export interface SkillsStep {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  logger?: { warn(obj: object, msg: string): void } | undefined;
}

/**
 * Run an ALLOWed skills tool use and shape its tool result. The instructions are the user's own
 * text, so they come back as written: neither wrapped as untrusted output nor tainted.
 * @param step - pool, user, agent and logger of the step.
 * @param use - the tool use id, its validated input and the tool's action.
 * @returns a tool_result block: the instructions, or an error for an unknown skill or a failure.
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
  const r = res.result as { instructions?: string; error?: string };
  if (r.instructions === undefined) {
    return { result: { ...block, content: r.error ?? UNKNOWN_SKILL, isError: true } };
  }
  return { result: { ...block, content: r.instructions, isError: false } };
}

import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import { NATIVE_DEVELOPMENT_SKILL_KEYS, skillRequirementKey } from '@magnet/api-contract/skills';
import { fileProposal, skillBaseHash, skillInstructions, withUserContext } from '@magnet/db';
import type { ModelBlock } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { inputProblem } from '../activities/arguments.js';

export const SKILLS_TOOL_PREFIX = 'skills@';
export const UNKNOWN_SKILL = 'unknown_skill';
export const SKILLS_FAILED_TEXT = 'skills_failed: the skills store is unavailable, try again later';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown skills action';
export const SKILL_NOT_GRANTED_TEXT =
  'skill_not_granted: you were not granted that skill; use only the skills listed for you';
const KEY_FIELD: Record<string, string> = { read: 'name', propose: 'key' };
export const SKILLS_ROLE_SQL = 'SET LOCAL ROLE agent_worker_skills';
export const PROPOSAL_FILED_TEXT =
  'Filed for the user to review. Do not wait for an answer; continue the task.';
const PROPOSAL_CAP = 3;
const PROPOSAL_MAX_CHARS = 16000;
export const PROPOSAL_CAP_TEXT = `You already have ${PROPOSAL_CAP} proposals waiting. Wait for the user to review them.`;
export const PROPOSAL_TOO_LARGE_TEXT = `Your proposal is too long: instructions can be at most ${PROPOSAL_MAX_CHARS} characters.`;
export const NO_SKILL_TO_UPDATE_TEXT = 'No such skill to update.';
export const PROPOSE_UNATTENDED_TEXT =
  'skills_unattended: skills cannot be proposed in an unattended run; continue the task without it';
const NO_TASK_TEXT = 'invalid: no task to file the proposal under';
const PROPOSE_INPUT_SCHEMA = (() => {
  const schema = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'skills')?.schema;
  const actions = schema?.['actions'] as Record<string, { input_schema?: unknown }> | undefined;
  return actions?.['propose']?.input_schema;
})();

export interface SkillsScope {
  grantedSkills?: readonly string[] | undefined;
  tools?: readonly { toolId: string; action: string }[] | undefined;
}

export interface SkillsCall extends SkillsScope {
  pool: pg.Pool;
  userId: string;
  agentId: string;
  taskId?: string | undefined;
  unattended?: boolean | undefined;
  taint?: readonly string[] | undefined;
  nativeDevelopment?: boolean | undefined;
  action: string;
  input: Record<string, unknown>;
  logger?: { warn(obj: object, msg: string): void };
}

export type SkillsOutcome = { ok: true; result: unknown } | { ok: false; text: string };

export function isSkillsTool(toolRef: string): boolean {
  return toolRef.startsWith(SKILLS_TOOL_PREFIX);
}

function grantedActions(call: SkillsCall): ReadonlySet<string> {
  return new Set((call.tools ?? []).map((t) => skillRequirementKey(t.toolId, t.action)));
}

function readSkill(call: SkillsCall, key: string): Promise<string | null> {
  return withUserContext(call.pool, call.userId, async (c) => {
    await c.query(SKILLS_ROLE_SQL);
    return skillInstructions(c, call.userId, call.agentId, key, grantedActions(call));
  });
}

interface ProposeInput {
  key: string;
  kind: 'new' | 'update';
  name: string;
  description: string;
  instructions: string;
}

const REFUSAL_TEXT = {
  proposal_cap: PROPOSAL_CAP_TEXT,
  proposal_too_large: PROPOSAL_TOO_LARGE_TEXT,
} as const;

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

async function read(call: SkillsCall): Promise<SkillsOutcome> {
  const key = call.input['name'];
  if (typeof key !== 'string') return { ok: true, result: { error: UNKNOWN_SKILL } };
  const instructions = await readSkill(call, key);
  return { ok: true, result: instructions === null ? { error: UNKNOWN_SKILL } : { instructions } };
}

function outsideGrant(call: SkillsCall): boolean {
  if (call.grantedSkills === undefined) return false;
  const key = call.input[KEY_FIELD[call.action] ?? ''];
  return typeof key !== 'string' || !call.grantedSkills.includes(key);
}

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

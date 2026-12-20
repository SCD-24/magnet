import { BUILTIN_SKILL_KEYS, ENGINEERING_SKILL_KEYS } from '@magnet/api-contract/skills';
import { SYSTEM_GUIDANCE_SECTIONS } from '@magnet/api-contract/system-guidance';
import {
  alwaysOnSkillKeys,
  effectiveGuidance,
  skillInstructions,
  skillsForAgent,
  withUserContext,
} from '@magnet/db';
import { PRELOAD_SKILLS_MAX_CHARS } from '@magnet/runtime-contracts';
import type { RunContext } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { CapLogger } from './agent-message-dropped.js';
import { relevantSkills, splitSkills, wantsRelevant } from './context-relevant-skills.js';
import type { RelevantDeps, RelevantRequest } from './context-relevant-skills.js';

export const COMPUTER_SETTINGS_TIMEOUT_MS = 5000;

const SKILLS_CAP = 100;

const SKILLS_TOOL_PREFIX = 'skills@';

export function hasSkillsTool(tools: { toolRef: string }[]): boolean {
  return tools.some((t) => t.toolRef.startsWith(SKILLS_TOOL_PREFIX));
}

export interface ComputerSettingsClient {
  getComputerSettings(
    req: { userId: string; agentId: string },
    options: { timeoutMs: number },
  ): Promise<{ isolated: boolean; sharedEnabled: boolean; rootEnabled: boolean }>;
  getControl?(
    req: { userId: string; agentId: string },
    options: { timeoutMs: number },
  ): Promise<{ lock: number }>;
}

export function sharedComputerSettings(client: ComputerSettingsClient): ComputerSettingsClient {
  const reads = new Map<string, ReturnType<ComputerSettingsClient['getComputerSettings']>>();
  return {
    getComputerSettings(ids, options) {
      const key = `${ids.userId}/${ids.agentId}`;
      const found = reads.get(key);
      if (found !== undefined) return found;
      const read = client.getComputerSettings(ids, options);
      reads.set(key, read);
      return read;
    },
  };
}

export interface EnvironmentDeps {
  pool: pg.Pool;
  computerRuntime?: ComputerSettingsClient;
  logger?: CapLogger;
  retrieval?: RelevantDeps['retrieval'];
}

export type EnvironmentFacts = Pick<
  RunContext,
  'computer' | 'unattended' | 'guidance' | 'skills' | 'relevantSkills' | 'skillsMore'
>;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function computerPlacement(
  deps: EnvironmentDeps,
  ids: { userId: string; agentId: string },
): Promise<NonNullable<RunContext['computer']>> {
  if (deps.computerRuntime === undefined) return 'unknown';
  try {
    const s = await deps.computerRuntime.getComputerSettings(ids, {
      timeoutMs: COMPUTER_SETTINGS_TIMEOUT_MS,
    });
    return { isolated: s.isolated, sharedEnabled: s.sharedEnabled, rootEnabled: s.rootEnabled };
  } catch (err) {
    deps.logger?.warn(
      { event: 'computer.settings_unreadable', agentId: ids.agentId, error: errorMessage(err) },
      'computer settings unreadable; the agent is told its placement is unknown',
    );
    return 'unknown';
  }
}

function defaultGuidance(): NonNullable<RunContext['guidance']> {
  return SYSTEM_GUIDANCE_SECTIONS.map((s) => ({ key: s.key, text: s.defaultText }));
}

async function userGuidance(
  deps: EnvironmentDeps,
  userId: string,
): Promise<NonNullable<RunContext['guidance']>> {
  try {
    return await withUserContext(deps.pool, userId, (c) =>
      effectiveGuidance(c, userId, SYSTEM_GUIDANCE_SECTIONS),
    );
  } catch (err) {
    deps.logger?.warn(
      { event: 'guidance.unreadable', error: errorMessage(err) },
      'system guidance unreadable; using the defaults',
    );
    return defaultGuidance();
  }
}

type SkillList = NonNullable<RunContext['skills']>;

const BUILTIN_KEYS: ReadonlySet<string> = new Set(BUILTIN_SKILL_KEYS);

function builtinsThenCapped(skills: SkillList): SkillList {
  const builtins = skills.filter((s) => BUILTIN_KEYS.has(s.key));
  const custom = skills.filter((s) => !BUILTIN_KEYS.has(s.key));
  return [...builtins, ...custom.slice(0, SKILLS_CAP)];
}

type SkillFields = Pick<RunContext, 'skills' | 'relevantSkills' | 'skillsMore'>;

async function searchedSkills(
  deps: EnvironmentDeps,
  ids: { userId: string; agentId: string },
  req: RelevantRequest,
  read: { skills: SkillList; alwaysOn: ReadonlySet<string> },
): Promise<SkillFields> {
  const { stable, leftOut } = splitSkills(read.skills, read.alwaysOn, SKILLS_CAP);
  const chosen = await relevantSkills(deps, ids, req, leftOut);
  if (chosen === undefined) return { skills: builtinsThenCapped(read.skills) };
  return {
    skills: stable,
    skillsMore: leftOut.length,
    ...(chosen.length === 0 ? {} : { relevantSkills: chosen }),
  };
}

async function agentSkills(
  deps: EnvironmentDeps,
  ids: { userId: string; agentId: string },
  granted: ReadonlySet<string>,
  req: RelevantRequest,
): Promise<SkillFields> {
  try {
    const read = await withUserContext(deps.pool, ids.userId, async (c) => {
      const skills = await skillsForAgent(c, ids.userId, ids.agentId, granted);
      const wants = wantsRelevant(deps, req, skills, SKILLS_CAP);
      return {
        skills,
        alwaysOn: wants ? await alwaysOnSkillKeys(c, ids.userId, ids.agentId) : undefined,
      };
    });
    if (read.alwaysOn === undefined) return { skills: builtinsThenCapped(read.skills) };
    return await searchedSkills(deps, ids, req, { skills: read.skills, alwaysOn: read.alwaysOn });
  } catch (err) {
    deps.logger?.warn(
      { event: 'skills.unreadable', agentId: ids.agentId, error: errorMessage(err) },
      'agent skills unreadable; the agent is told no skills are listed',
    );
    return {};
  }
}

function onlyKeys(skills: RunContext['skills'], keys: string[] | undefined) {
  return keys === undefined || skills === undefined
    ? skills
    : skills.filter((s) => keys.includes(s.key));
}

const ENGINEERING_KEYS: ReadonlySet<string> = new Set(ENGINEERING_SKILL_KEYS);

function preloadOrder(listed: SkillList) {
  const rank = (key: string) => Number(ENGINEERING_KEYS.has(key));
  return [...listed.entries()].sort(([, a], [, b]) => rank(a.key) - rank(b.key));
}

async function preloadedTexts(
  c: pg.PoolClient,
  ids: { userId: string; agentId: string },
  listed: SkillList,
  granted: ReadonlySet<string>,
): Promise<SkillList> {
  const out = [...listed];
  let total = 0;
  for (const [i, skill] of preloadOrder(listed)) {
    const text = await skillInstructions(c, ids.userId, ids.agentId, skill.key, granted);
    if (text === null) continue;
    total += text.length;
    if (total > PRELOAD_SKILLS_MAX_CHARS) break;
    out[i] = { ...skill, instructions: text };
  }
  return out;
}

async function withInstructions(
  deps: EnvironmentDeps,
  ids: { userId: string; agentId: string },
  listed: SkillList,
  granted: ReadonlySet<string>,
): Promise<SkillList> {
  try {
    return await withUserContext(deps.pool, ids.userId, (c) =>
      preloadedTexts(c, ids, listed, granted),
    );
  } catch (err) {
    deps.logger?.warn(
      { event: 'skills.preload_unreadable', agentId: ids.agentId, error: errorMessage(err) },
      'skill texts unreadable; the sub-agent loads its skills with the skills tool',
    );
    return listed;
  }
}

async function listedSkills(
  deps: EnvironmentDeps,
  ids: { userId: string; agentId: string },
  req: { skillKeys?: string[]; preloadSkills?: boolean },
  read: { skills: RunContext['skills']; granted: ReadonlySet<string> },
): Promise<RunContext['skills']> {
  const keyed = onlyKeys(read.skills, req.skillKeys);
  return req.preloadSkills === true && keyed !== undefined && keyed.length > 0
    ? withInstructions(deps, ids, keyed, read.granted)
    : keyed;
}

interface EnvironmentRequest {
  userId: string;
  agentId: string;
  computerGuidance?: boolean;
  unattended?: boolean;
  skillsGranted?: boolean;
  skillKeys?: string[];
  granted?: ReadonlySet<string>;
  preloadSkills?: boolean;
  query?: string;
  taskId?: string;
  threadId?: string;
  retrievalEnabled?: boolean;
}

export async function environmentFacts(
  deps: EnvironmentDeps,
  req: EnvironmentRequest,
): Promise<EnvironmentFacts> {
  const { userId, agentId } = req;
  const granted = req.granted ?? new Set<string>();
  const [computer, guidance, found] = await Promise.all([
    req.computerGuidance === true ? computerPlacement(deps, { userId, agentId }) : undefined,
    userGuidance(deps, userId),
    req.skillsGranted === true ? agentSkills(deps, { userId, agentId }, granted, req) : undefined,
  ]);
  const listed = await listedSkills(deps, { userId, agentId }, req, {
    skills: found?.skills,
    granted,
  });
  return {
    ...(computer === undefined ? {} : { computer }),
    ...(req.unattended === true ? { unattended: true } : {}),
    ...(listed === undefined ? {} : { skills: listed }),
    ...(found?.relevantSkills === undefined ? {} : { relevantSkills: found.relevantSkills }),
    ...(found?.skillsMore === undefined ? {} : { skillsMore: found.skillsMore }),
    guidance,
  };
}

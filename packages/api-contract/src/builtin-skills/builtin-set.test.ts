import { readdirSync } from 'node:fs';

import {
  PRELOAD_SKILLS_MAX_CHARS,
  REVIEWER_TOOL_ACTIONS,
  neverGrantableToSubAgents,
} from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';

import { PLAN_LEAD_ONLY_ACTIONS } from '../plan.js';
import { skillRequirementKey } from '../skills.js';
import { missingSkillTexts, skillFacts, skillProblems } from './consistency.js';
import { DEV_IMPLEMENT } from './dev-implement.js';
import { DEV_MAP } from './dev-map.js';
import { DEV_PLAN } from './dev-plan.js';
import { DEV_REVIEW } from './dev-review.js';
import { DEV_SETUP } from './dev-setup.js';
import type { DevSkill } from './dev-skill.js';
import { DEV_WORKFLOW } from './dev-workflow.js';
import { DEV_BUILTIN_SKILLS } from './index.js';

/** Splits a requirement key `<tool_id>:<action>` into its parts. */
function splitRequirement(key: string): [string, string] {
  const colon = key.indexOf(':');
  return [key.slice(0, colon), key.slice(colon + 1)];
}

/** Whether a skill requires a plan action only the lead may call. */
function holdsLeadOnlyPlanAction(skill: DevSkill): boolean {
  return skill.requires.some((key) => {
    const [toolId, action] = splitRequirement(key);
    return toolId === 'plan' && PLAN_LEAD_ONLY_ACTIONS.includes(action);
  });
}

describe('DEV_BUILTIN_SKILLS', () => {
  it('has no consistency problem in any entry', () => {
    const facts = skillFacts();
    for (const skill of DEV_BUILTIN_SKILLS) expect(skillProblems(skill, facts)).toEqual([]);
  });

  it('has a text file for every skill a text names', () => {
    const folder = new URL('.', import.meta.url);
    const files = readdirSync(folder).filter((name) => name.endsWith('.ts'));
    for (const skill of DEV_BUILTIN_SKILLS) expect(missingSkillTexts(skill, files)).toEqual([]);
  });

  it('has unique keys', () => {
    const keys = DEV_BUILTIN_SKILLS.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('asks of dev-review only what the reviewer the runtime starts is granted', () => {
    const granted = REVIEWER_TOOL_ACTIONS.flatMap((grant) =>
      grant.actions.map((action) => skillRequirementKey(grant.tool_id, action)),
    );
    for (const key of DEV_REVIEW.requires) expect(granted).toContain(key);
  });

  it('asks of the sub-agent skills nothing a sub-agent can never be granted', () => {
    for (const skill of [DEV_IMPLEMENT, DEV_MAP, DEV_SETUP]) {
      for (const key of skill.requires) {
        expect(neverGrantableToSubAgents(...splitRequirement(key)), key).toBe(false);
      }
    }
  });

  it('keeps a lead-only plan action in dev-workflow and dev-plan', () => {
    expect(holdsLeadOnlyPlanAction(DEV_WORKFLOW)).toBe(true);
    expect(holdsLeadOnlyPlanAction(DEV_PLAN)).toBe(true);
  });

  it('keeps dev-implement, dev-map and dev-setup together within the preload limit', () => {
    const total = [DEV_IMPLEMENT, DEV_MAP, DEV_SETUP].reduce(
      (sum, skill) => sum + skill.instructions.length,
      0,
    );
    expect(total).toBeLessThan(PRELOAD_SKILLS_MAX_CHARS);
  });
});

import { describe, expect, it } from 'vitest';
import {
  AGENT_TOOLS_MAX_ACTIONS,
  AGENT_TOOL_ACTIONS_MAX,
  countAgentToolActions,
} from './agent-tools.js';
import {
  DEFAULT_AGENT_TOOLS,
  FIRST_PARTY_TOOL_SEEDS,
  OPT_IN_AGENT_TOOLS,
} from './first-party-tools.js';
import { PLAN_ACTION_NAMES, PLAN_LEAD_ONLY_ACTIONS, PLAN_TOOL_ID } from './plan.js';
import {
  AgentSetupState,
  BUILTIN_SETUPS,
  CustomSetupKey,
  GENERAL_SETUP_KEY,
  PutAgentSetup,
  SETUP_KEY_PATTERN,
  SETUP_ONLY_TOOL_IDS,
  SETUP_SKILLS_MAX,
  SETUP_TITLE_MAX,
  SETUP_TOOLS_MAX,
  SaveSetupBody,
  builtinSetup,
} from './setups.js';
import {
  BUILTIN_SKILLS,
  DEV_SKILL_KEYS,
  ENGINEERING_SKILL_KEYS,
  builtinSkill,
  skillRequirementKey,
} from './skills.js';

const ULID = '01HZY3V6Q8M2N4P5R7S9T0VWXY';
const SAVE: SaveSetupBody = { title: 'Mine', description: '', fromAgent: ULID };
const PUT: PutAgentSetup = { key: GENERAL_SETUP_KEY, expected_version: 1 };
const LONG_TITLE = 'x'.repeat(SETUP_TITLE_MAX + 1);

describe('BUILTIN_SETUPS', () => {
  it('holds General, Developer and QA; the two dev setups listed under the flag', () => {
    expect(BUILTIN_SETUPS.map((s) => s.key)).toEqual([GENERAL_SETUP_KEY, 'developer', 'qa']);
    expect(builtinSetup(GENERAL_SETUP_KEY)).toMatchObject({
      listed: 'always',
      tools: 'user-defaults',
      skills: [],
      settings: { subAgents: true },
    });
    for (const key of ['developer', 'qa']) {
      expect(builtinSetup(key)).toMatchObject({ listed: 'flag', settings: { subAgents: true } });
    }
  });

  it('gives every built-in a key of a valid shape', () => {
    for (const setup of BUILTIN_SETUPS) expect(setup.key).toMatch(SETUP_KEY_PATTERN);
  });
});

/** The built-in setups with a grant list, with that list. */
const GRANTING = BUILTIN_SETUPS.flatMap((s) =>
  s.tools === 'user-defaults' ? [] : [{ ...s, grants: s.tools }],
);
/** The actions a built-in setup grants of one tool. */
const grantedOf = (key: string, toolId: string) =>
  GRANTING.find((s) => s.key === key)?.grants.find((g) => g.tool_id === toolId)?.actions ?? [];

describe.each(GRANTING)('built-in setup $key', ({ grants, skills }) => {
  it('grants only seeded first-party tools and actions, none repeated', () => {
    const ids = grants.map((g) => g.tool_id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const grant of grants) {
      const seed = FIRST_PARTY_TOOL_SEEDS.find((t) => t.id === grant.tool_id);
      const actions = Object.keys((seed?.schema['actions'] ?? {}) as Record<string, unknown>);
      expect(seed, grant.tool_id).toBeDefined();
      for (const action of grant.actions) expect(actions, grant.tool_id).toContain(action);
      expect(new Set(grant.actions).size).toBe(grant.actions.length);
      expect(grant.actions.length).toBeLessThanOrEqual(AGENT_TOOLS_MAX_ACTIONS);
    }
    expect(grants.length).toBeLessThanOrEqual(SETUP_TOOLS_MAX);
  });

  it('lists built-in skills whose every requirement it grants itself', () => {
    const keys = BUILTIN_SKILLS.map((s) => s.key as string);
    const held = new Set(
      grants.flatMap((g) => g.actions.map((a) => skillRequirementKey(g.tool_id, a))),
    );
    expect(skills.length).toBeLessThanOrEqual(SETUP_SKILLS_MAX);
    expect(new Set(skills).size).toBe(skills.length);
    for (const key of skills) {
      expect(keys).toContain(key);
      for (const need of builtinSkill(key)?.requires ?? []) expect(held, key).toContain(need);
    }
  });

  it('grants each setup-only tool its skills need explicitly', () => {
    const ids = grants.map((g) => g.tool_id);
    const needed = skills
      .flatMap((k) => builtinSkill(k)?.requires ?? [])
      .map((r) => r.split(':')[0]);
    for (const id of SETUP_ONLY_TOOL_IDS.filter((t) => needed.includes(t)))
      expect(ids).toContain(id);
  });
});

describe('the action total of an agent on built-in setups', () => {
  // Applying a setup adds the actions the agent lacks (platform-api `addSetup`). Every built-in
  // grant is version 1, so the distinct actions of the concatenated grants are that union.
  const base = [...DEFAULT_AGENT_TOOLS, ...OPT_IN_AGENT_TOOLS];

  it.each(BUILTIN_SETUPS)('fits with the defaults and opt-ins plus $key', ({ tools }) => {
    const added = tools === 'user-defaults' ? [] : tools;
    expect(countAgentToolActions([...base, ...added])).toBeLessThanOrEqual(AGENT_TOOL_ACTIONS_MAX);
  });

  it('fits even with every built-in setup at once', () => {
    const every = GRANTING.flatMap((s) => s.grants);
    expect(countAgentToolActions([...base, ...every])).toBeLessThanOrEqual(AGENT_TOOL_ACTIONS_MAX);
  });
});

describe('the skills of the dev setups', () => {
  it('give Developer twelve dev and twenty-two engineering skills, QA ten', () => {
    const developer = [...DEV_SKILL_KEYS, ...ENGINEERING_SKILL_KEYS];
    expect([...(builtinSetup('developer')?.skills ?? [])].sort()).toEqual([...developer].sort());
    expect(builtinSetup('developer')?.skills).toEqual(developer);
    expect(developer).toEqual(
      expect.arrayContaining(['test-selection', 'test-levels', 'tests-when-behaviour-changes']),
    );
    expect(builtinSetup('qa')?.skills).toEqual([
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
    ]);
    for (const key of ['developer', 'qa'])
      expect(builtinSetup(key)?.skills.length).toBeLessThanOrEqual(SETUP_SKILLS_MAX);
  });
});

describe('the plan grants of the dev setups', () => {
  it('give Developer every plan action and QA no lead-only action and no record_review', () => {
    expect([...grantedOf('developer', PLAN_TOOL_ID)].sort()).toEqual([...PLAN_ACTION_NAMES].sort());
    const qa = grantedOf('qa', PLAN_TOOL_ID);
    expect(qa.length).toBeGreaterThan(0);
    for (const action of [...PLAN_LEAD_ONLY_ACTIONS, 'record_review'])
      expect(qa).not.toContain(action);
  });
});

describe('setup request bodies', () => {
  it('accepts valid bodies', () => {
    expect(SaveSetupBody.safeParse(SAVE).success).toBe(true);
    expect(PutAgentSetup.safeParse(PUT).success).toBe(true);
  });

  it('rejects an unknown field', () => {
    expect(SaveSetupBody.safeParse({ ...SAVE, extra: 1 }).success).toBe(false);
    expect(PutAgentSetup.safeParse({ ...PUT, extra: 1 }).success).toBe(false);
  });

  it('rejects a title over the limit', () => {
    expect(SaveSetupBody.safeParse({ ...SAVE, title: LONG_TITLE }).success).toBe(false);
  });

  it('rejects expected_version 0', () => {
    expect(PutAgentSetup.safeParse({ ...PUT, expected_version: 0 }).success).toBe(false);
  });
});

describe('AgentSetupState', () => {
  const STATE = {
    key: null,
    title: 'General',
    subAgents: true,
    added: [],
    pendingSkills: [],
    definitionVersion: 1,
  };

  it('parses staleSkills and accepts a state without it', () => {
    const stale = AgentSetupState.parse({ ...STATE, staleSkills: ['a'] });
    expect(stale.staleSkills).toEqual(['a']);
    expect(AgentSetupState.parse(STATE).staleSkills).toBeUndefined();
    expect(AgentSetupState.safeParse({ ...STATE, staleSkills: [1] }).success).toBe(false);
  });
});

describe('CustomSetupKey', () => {
  it('accepts custom- and a lowercase ULID and rejects other shapes', () => {
    expect(CustomSetupKey.safeParse(`custom-${ULID.toLowerCase()}`).success).toBe(true);
    expect(CustomSetupKey.safeParse(`custom-${ULID}`).success).toBe(false);
    expect(CustomSetupKey.safeParse('custom-x').success).toBe(false);
  });
});

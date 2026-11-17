import { describe, expect, it } from 'vitest';
import {
  AgentSetupState,
  BUILTIN_SETUPS,
  CustomSetupKey,
  GENERAL_SETUP_KEY,
  PutAgentSetup,
  SETUP_KEY_PATTERN,
  SETUP_TITLE_MAX,
  SaveSetupBody,
  builtinSetup,
} from './setups.js';

const ULID = '01HZY3V6Q8M2N4P5R7S9T0VWXY';
const SAVE: SaveSetupBody = { title: 'Mine', description: '', fromAgent: ULID };
const PUT: PutAgentSetup = { key: GENERAL_SETUP_KEY, expected_version: 1 };
const LONG_TITLE = 'x'.repeat(SETUP_TITLE_MAX + 1);

describe('BUILTIN_SETUPS', () => {
  it('holds only General, listed always, with the user defaults and sub-agents on', () => {
    expect(BUILTIN_SETUPS.map((s) => s.key)).toEqual([GENERAL_SETUP_KEY]);
    expect(builtinSetup(GENERAL_SETUP_KEY)).toMatchObject({
      listed: 'always',
      tools: 'user-defaults',
      skills: [],
      settings: { subAgents: true },
    });
    expect(builtinSetup('developer')).toBeUndefined();
  });

  it('gives every built-in a key of a valid shape', () => {
    for (const setup of BUILTIN_SETUPS) expect(setup.key).toMatch(SETUP_KEY_PATTERN);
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

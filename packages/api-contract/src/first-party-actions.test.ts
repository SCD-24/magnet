import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AGENT_TOOLS,
  FIRST_PARTY_TOOL_IDS,
  FIRST_PARTY_TOOL_SEEDS,
} from './first-party-tools.js';

const NOT_IN_DEFAULTS: Readonly<Record<string, readonly string[]>> = {
  computer: ['run_job'],
};
const SETUP_ONLY = ['plan', 'ask_user', 'decision'];

const seedActions = (id: string): string[] =>
  Object.keys(
    (FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === id)?.schema['actions'] ?? {}) as Record<
      string,
      unknown
    >,
  );

describe('first-party action names (#830)', () => {
  it('seeds every first-party tool id once', () => {
    expect(FIRST_PARTY_TOOL_SEEDS.map((s) => s.id).sort()).toEqual(
      [...FIRST_PARTY_TOOL_IDS].sort(),
    );
  });

  it.each([...FIRST_PARTY_TOOL_IDS])('%s: risk classes name exactly the seeded actions', (id) => {
    const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === id);
    expect(Object.keys(seed?.riskClasses ?? {}).sort()).toEqual(seedActions(id).sort());
  });

  it.each([...FIRST_PARTY_TOOL_IDS])('%s: default allowlist equals the seeded actions', (id) => {
    const held = DEFAULT_AGENT_TOOLS.find((t) => t.tool_id === id);
    if (SETUP_ONLY.includes(id)) {
      expect(held).toBeUndefined();
      return;
    }
    const expected = seedActions(id).filter((a) => !(NOT_IN_DEFAULTS[id] ?? []).includes(a));
    expect([...(held?.actions ?? [])].sort()).toEqual(expected.sort());
  });
});

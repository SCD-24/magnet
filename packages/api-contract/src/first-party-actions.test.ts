import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AGENT_TOOLS,
  FIRST_PARTY_TOOL_IDS,
  FIRST_PARTY_TOOL_SEEDS,
} from './first-party-tools.js';

/** Seeded actions that the default allowlist leaves out on purpose (setup-only), by tool id. */
const NOT_IN_DEFAULTS: Readonly<Record<string, readonly string[]>> = {
  computer: ['run_job'],
  // Sends a request with a secret attached (#45): an agent gets it only when the user lists it.
  secrets: ['send'],
};
/** First-party tools that no default agent holds (setup-only or opt-in). */
const SETUP_ONLY = ['plan', 'ask_user'];

/**
 * The Guard matches a grant's actions against the action of the tool_ref the runtime sends, which
 * is a key of the seed schema's `actions` (tool-mcp-registry describeAction). Those names, the
 * risk classes and the default allowlist (what syncFirstPartyGrants writes to
 * policy."grant".actions) must agree, or the Guard answers action_not_granted (#830).
 */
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

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AGENT_TOOLS,
  FIRST_PARTY_TOOL_IDS,
  FIRST_PARTY_TOOL_SEEDS,
} from './first-party-tools.js';
import { PLAN_RISK_CLASSES, PLAN_SCHEMA } from './first-party-tools-plan.js';
import { PLAN_ACTION_NAMES, PLAN_ACTIONS, PLAN_DESTINATION } from './plan.js';
import { SETUP_ONLY_TOOL_IDS, isSetupOnlyTool } from './setups.js';

type Action = { destination: string; input_schema: Record<string, unknown> };
const actions = PLAN_SCHEMA.actions as Record<string, Action>;

/** Every object schema in a JSON Schema tree. */
function objectSchemas(
  node: unknown,
  found: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  if (Array.isArray(node)) {
    node.forEach((item) => objectSchemas(item, found));
  } else if (node !== null && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (record.type === 'object') found.push(record);
    Object.values(record).forEach((value) => objectSchemas(value, found));
  }
  return found;
}

describe('plan tool seed', () => {
  it('lists the plan actions in table order with their risk classes', () => {
    const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'plan');
    expect(seed).toBeDefined();
    expect(Object.keys(seed?.schema.actions as object)).toEqual(PLAN_ACTION_NAMES);
    expect(seed?.riskClasses).toEqual(PLAN_RISK_CLASSES);
    expect(PLAN_RISK_CLASSES).toEqual(
      Object.fromEntries(PLAN_ACTIONS.map((a) => [a.name, a.risk])),
    );
  });

  it('routes every action to the plan destination with closed object schemas', () => {
    expect(PLAN_SCHEMA.allowed_domains).toEqual([PLAN_DESTINATION]);
    for (const action of Object.values(actions)) {
      expect(action.destination).toBe(PLAN_DESTINATION);
      expect(action.input_schema.type).toBe('object');
    }
    const objects = objectSchemas(actions);
    expect(objects.length).toBeGreaterThan(PLAN_ACTIONS.length);
    for (const schema of objects) expect(schema).toMatchObject({ additionalProperties: false });
  });

  it('is a first-party tool but not a new-agent default', () => {
    expect(FIRST_PARTY_TOOL_IDS).toContain('plan');
    expect(FIRST_PARTY_TOOL_IDS.at(-2)).toBe('plan');
    expect(FIRST_PARTY_TOOL_SEEDS.at(-2)?.id).toBe('plan');
    expect(DEFAULT_AGENT_TOOLS.map((t) => t.tool_id)).not.toContain('plan');
  });

  it('names only first-party tools no default grants as setup-only', () => {
    expect(SETUP_ONLY_TOOL_IDS).toEqual(['plan', 'memory']);
    const defaults = DEFAULT_AGENT_TOOLS.map((t) => t.tool_id);
    for (const id of SETUP_ONLY_TOOL_IDS) {
      expect(FIRST_PARTY_TOOL_IDS).toContain(id);
      expect(defaults).not.toContain(id);
      expect(isSetupOnlyTool(id)).toBe(true);
    }
    expect(isSetupOnlyTool('files')).toBe(false);
  });
});

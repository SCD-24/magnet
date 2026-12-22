import { describe, expect, it } from 'vitest';
import { FIRST_PARTY_ACTIONS_EVER } from './first-party-actions-ever.js';
import {
  DECISION_DESCRIPTION,
  DECISION_DESTINATION,
  DECISION_RISK_CLASSES,
  DECISION_SCHEMA,
  DECISION_TEXT_MAX,
  DECISION_TOOL_ID,
} from './first-party-tools-decision.js';
import {
  DEFAULT_AGENT_TOOLS,
  FIRST_PARTY_TOOL_IDS,
  FIRST_PARTY_TOOL_SEEDS,
  OPT_IN_AGENT_TOOLS,
} from './first-party-tools.js';
import { isSetupOnlyTool } from './setups.js';
import { TOOL_DISPLAY_NAMES } from './tool-catalog.js';

type RecordAction = {
  destination: string;
  input_schema: {
    properties: Record<string, { maxLength?: number; minLength?: number }>;
    required: string[];
    additionalProperties: boolean;
  };
};

const action = (): RecordAction =>
  (DECISION_SCHEMA as { actions: { record: RecordAction } }).actions.record;

describe('decision tool seed', () => {
  it('has one action, record, at internal:decision', () => {
    expect(DECISION_TOOL_ID).toBe('decision');
    expect(DECISION_DESTINATION).toBe('internal:decision');
    expect(Object.keys((DECISION_SCHEMA as { actions: object }).actions)).toEqual(['record']);
    expect(DECISION_SCHEMA['allowed_domains']).toEqual(['internal:decision']);
    expect(action().destination).toBe('internal:decision');
  });

  it('takes only text: no agent, thread, taint or source field', () => {
    const { input_schema: schema } = action();
    expect(Object.keys(schema.properties)).toEqual(['text']);
    expect(schema.required).toEqual(['text']);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties['text']).toMatchObject({ minLength: 1, maxLength: DECISION_TEXT_MAX });
  });

  it('is a write-reversible action everywhere the catalogue names it', () => {
    expect(DECISION_RISK_CLASSES).toEqual({ record: 'write-reversible' });
    expect(FIRST_PARTY_ACTIONS_EVER['decision']).toEqual({ record: 'write-reversible' });
  });

  it('is labelled Decisions and described in plain words', () => {
    expect(TOOL_DISPLAY_NAMES['decision']).toBe('Decisions');
    expect(DECISION_DESCRIPTION.length).toBeGreaterThan(0);
  });

  it('is a first-party tool and an opt-in grant, not a new-agent default', () => {
    expect(FIRST_PARTY_TOOL_IDS.at(-1)).toBe('decision');
    expect(FIRST_PARTY_TOOL_SEEDS.at(-1)?.id).toBe('decision');
    expect(OPT_IN_AGENT_TOOLS).toContainEqual({
      tool_id: 'decision',
      version: 1,
      actions: ['record'],
    });
    expect(DEFAULT_AGENT_TOOLS.map((t) => t.tool_id)).not.toContain('decision');
    expect(isSetupOnlyTool('decision')).toBe(false);
  });
});

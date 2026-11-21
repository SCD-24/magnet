import { describe, expect, it } from 'vitest';
// Relative import: agent-worker does not depend on @magnet/api-contract (see first-party-tool-schemas.test.ts).
import { FIRST_PARTY_TOOL_SEEDS } from '../../../../packages/api-contract/src/first-party-tools.js';
import { inputProblem } from './arguments.js';

interface ActionSchema {
  input_schema: Record<string, unknown>;
}

const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'plan');
const update = (seed?.schema.actions as Record<string, ActionSchema>)['update']!.input_schema;
const PLAN_ID = '01J00000000000000000000000';
const call = (repo_standards: unknown): string | undefined =>
  inputProblem(update, { plan: PLAN_ID, repo_standards });

describe('plan.update repo_standards schema', () => {
  it('accepts a document with typed keys and notes, and an empty one', () => {
    const doc = {
      coding: { max_file_lines: 400, naming: 'camelCase', notes: 'Keep it small.' },
      testing: { tests_with_change: true, min_coverage_percent: 80 },
      error_handling: { no_silent_catch: true },
    };
    expect(call(doc)).toBeUndefined();
    expect(call({})).toBeUndefined();
  });

  it('refuses an unknown group, an unknown key, a wrong type and a number out of range', () => {
    expect(call({ style: { naming: 'x' } })).toBeDefined();
    expect(call({ coding: { max_lines: 400 } })).toBeDefined();
    expect(call({ coding: { naming: 5 } })).toBeDefined();
    expect(call({ coding: { max_file_lines: 49 } })).toBeDefined();
    expect(call({ coding: { max_file_lines: 5001 } })).toBeDefined();
    expect(call({ testing: { min_coverage_percent: 101 } })).toBeDefined();
    expect(call({ coding: { naming: 'x'.repeat(301) } })).toBeDefined();
  });

  it('refuses an empty note by the schema', () => {
    const problem = call({ coding: { notes: '' } });
    expect(problem).toBeDefined();
    expect(call({ coding: { notes: 'x' } })).toBeUndefined();
  });
});

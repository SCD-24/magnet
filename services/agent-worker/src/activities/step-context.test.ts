import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { toolContext } from './step-context.js';
import { base } from './step-harness.js';
import type { ActivityDeps } from './step.js';

const deps = {} as ActivityDeps;
const gate = () => Promise.resolve(false);
const skill = (key: string) => ({ key, name: key, description: '' });
const subAgent = { depth: 1, maxDepth: 2, tools: [{ tool_id: 'skills', actions: ['read'] }] };
const withContext = (context: Partial<RunAgentStepInput['context']>): RunAgentStepInput => ({
  ...base,
  context: { ...base.context, ...context },
});

describe('toolContext skill ceiling', () => {
  it('bounds a sub-agent turn to the skill keys it was granted', () => {
    const input = withContext({ subAgent, skills: [skill('a'), skill('c')] });
    expect(toolContext(deps, input, gate).grantedSkills).toEqual(['a', 'c']);
  });

  it('grants a sub-agent no skill when its list is unset', () => {
    expect(toolContext(deps, withContext({ subAgent }), gate).grantedSkills).toEqual([]);
  });

  it('sets no ceiling on an ordinary turn, whatever skills are listed', () => {
    const ctx = toolContext(deps, withContext({ skills: [skill('a')] }), gate);
    expect('grantedSkills' in ctx).toBe(false);
  });
});

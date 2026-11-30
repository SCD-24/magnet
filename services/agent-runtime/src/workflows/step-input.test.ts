import type { RuntimeActivities, TaskWorkflowInput } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { toStepInput } from './step-input.js';

const input: TaskWorkflowInput = {
  ...{ taskId: 'T', userId: 'U', ownerAgentId: 'A', threadId: 'TH', sourceEventId: 'E' },
  ...{ mode: 'normal', userText: 'hi' },
};
const built: Awaited<ReturnType<RuntimeActivities['buildContext']>> = {
  context: { turns: [], memoryItems: [], threadGoal: 'ship it' },
  ...{ instructions: 'i', modelClass: 'triage', tools: [], definitionVersion: '1' },
};

describe('toStepInput', () => {
  it('carries the effort, the side flag and the thread goal', () => {
    const step = toStepInput({ ...input, side: true }, { ...built, effort: 'high' });
    expect(step).toMatchObject({ effort: 'high', side: true, context: { threadGoal: 'ship it' } });
  });

  it('adds neither key for an ordinary task of an agent without effort', () => {
    const step = toStepInput(input, built);
    expect(step).not.toHaveProperty('effort');
    expect(step).not.toHaveProperty('side');
  });
});

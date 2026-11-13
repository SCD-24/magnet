import { describe, expect, it } from 'vitest';
import { APPROVAL_NOT_GRANTED_TEXT } from './delegation-wait.js';

describe('taskWorkflow module', () => {
  it('exports taskWorkflow', async () => {
    const mod = await import('./task-workflow.js');
    expect(typeof mod.taskWorkflow).toBe('function');
  });
});

describe('approval timeout text', () => {
  it('matches the text the agent worker gives a timed-out approval (worker-outcome.ts)', () => {
    expect(APPROVAL_NOT_GRANTED_TEXT).toBe(
      'approval not granted in time; nothing ran. Do not repeat the call: tell the user what is waiting and continue with what you can do.',
    );
  });
});

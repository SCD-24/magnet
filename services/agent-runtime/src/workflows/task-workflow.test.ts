import { describe, expect, it } from 'vitest';

describe('taskWorkflow module', () => {
  it('exports taskWorkflow', async () => {
    const mod = await import('./task-workflow.js');
    expect(typeof mod.taskWorkflow).toBe('function');
  });
});

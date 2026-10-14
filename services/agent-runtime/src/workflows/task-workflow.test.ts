import { describe, expect, it } from 'vitest';
import * as mod from './task-workflow.js';

describe('task-workflow', () => {
  it('exports taskWorkflow', () => {
    expect(typeof mod.taskWorkflow).toBe('function');
  });

  it('returns not_implemented', async () => {
    const result = await mod.taskWorkflow({
      taskId: 't',
      userId: 'u',
      ownerAgentId: 'a',
      mode: 'normal',
    });
    expect(result).toEqual({ status: 'not_implemented' });
  });
});

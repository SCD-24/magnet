import { describe, expect, it } from 'vitest';
import { runAgentStep } from './index.js';

describe('runAgentStep', () => {
  it('returns the not_implemented placeholder', async () => {
    expect(await runAgentStep({ taskId: 't', userId: 'u' })).toEqual({
      status: 'not_implemented',
    });
  });
});

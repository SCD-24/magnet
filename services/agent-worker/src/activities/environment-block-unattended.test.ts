import type { AgentTool, RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { unattendedBlock } from './environment-block.js';

const unattended: RunContext = { turns: [], memoryItems: [], unattended: true };

function tool(toolId: string, action: string): AgentTool {
  return {
    ...{ modelName: `_`, toolRef: `@1:`, toolId, action },
    ...{ version: 1, description: '', inputSchema: {}, destination: '', credentialHandle: '' },
  };
}

const ROUTINE_NOTE =
  'Creating a routine waits for a human to approve it; if nobody does, this run fails.';

describe('unattendedBlock routine create note', () => {
  it('is left out when routines_create is not granted', () => {
    const text = unattendedBlock(unattended, [tool('computer', 'exec'), tool('routines', 'list')]);
    expect(text).not.toContain('Creating a routine');
  });

  it('is said when routines_create is granted', () => {
    const text = unattendedBlock(unattended, [
      tool('routines', 'list'),
      tool('routines', 'create'),
    ]);
    expect(text).toContain(ROUTINE_NOTE);
  });
});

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

describe('unattendedBlock desktop input (#860 F2)', () => {
  const INPUTS = ['click', 'type', 'key', 'scroll', 'set_value', 'move'];
  const NAMING = 'mouse and keyboard input (click, type, key, scroll, set_value, move)';

  it('names mouse and keyboard input once when any input action is granted', () => {
    const text = unattendedBlock(unattended, [
      ...INPUTS.map((a) => tool('computer', a)),
      tool('computer', 'screenshot'),
    ]);
    expect(text).toContain('Refused outright here: ' + NAMING + ', and requests to hosts');
    expect(text.split(NAMING)).toHaveLength(2);
  });

  it('leaves it out when no input action is granted', () => {
    const text = unattendedBlock(unattended, [tool('computer', 'exec')]);
    expect(text).not.toContain('mouse and keyboard');
  });
});

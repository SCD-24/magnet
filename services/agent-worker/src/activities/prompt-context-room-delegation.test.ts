import { DELEGATION_WAIT_MINUTES } from '@magnet/runtime-contracts';
import type { RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { volatileContext } from './prompt-context.js';

const base: RunContext = { turns: [], memoryItems: [] };
const roomMembers = [
  { handle: 'lead', title: 'Lead', description: 'Coordinates', self: true, lead: true },
  { handle: 'researcher', title: 'Researcher', description: 'Finds sources' },
  { handle: 'writer', title: 'Writer', description: 'Writes' },
];

describe('volatileContext delegation in a room', () => {
  it('tells the lead it may hand tasks to the listed members and that results come back to it', () => {
    const delegation = { handles: ['researcher', 'writer'] };
    const text = volatileContext({ ...base, roomMembers, delegation });
    expect(text).toContain(
      '<delegation_targets>\nAs the room lead you can hand tasks to these members with delegate_task:\n- @researcher\n- @writer\n</delegation_targets>',
    );
    expect(text).toContain('Each result comes back to you, not to the room');
    expect(text).toContain('call delegate_task once per teammate in the same turn');
    expect(text).toContain(
      `has not finished within ${DELEGATION_WAIT_MINUTES} minutes is cancelled`,
    );
  });

  it('says nothing about delegate_task to a member who is not offered it', () => {
    const members = roomMembers.map((m) => ({ ...m, self: m.handle === 'writer' }));
    const text = volatileContext({ ...base, roomMembers: members });
    expect(text).not.toContain('delegate_task');
    expect(text).not.toContain('<delegation_targets>');
  });
});

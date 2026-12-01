import { describe, expect, it } from 'vitest';
import { FIRST_PARTY_TOOL_SEEDS } from './first-party-tools.js';
import { ROOMS_DESCRIPTION } from './first-party-tools-rooms.js';

/** Issue #884: what the model reads about `files` and `rooms` must match how they are gated. */
describe('first-party tool descriptions (Refs #884)', () => {
  it('tells the model to use the computer exec action for repository work, not files', () => {
    const files = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'files');
    expect(files?.description).toMatch(/repository work/);
    expect(files?.description).toMatch(/computer tool's exec action/);
  });

  it('says rooms is offered on one-to-one chat turns only, in the seed and the constant', () => {
    const rooms = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'rooms');
    expect(rooms?.description).toBe(ROOMS_DESCRIPTION);
    expect(ROOMS_DESCRIPTION).toMatch(/one-to-one chat turns only/);
    expect(ROOMS_DESCRIPTION).toMatch(/turn in a room does not have this tool/);
  });
});

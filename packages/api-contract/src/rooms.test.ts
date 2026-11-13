import { ROOM_MAX_AGENTS } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { CreateRoom, Room, RoomMember, UpdateRoom } from './index.js';

const TITLE_MAX = 80;
const agents = (n: number): string[] => Array.from({ length: n }, (_, i) => `A${i + 1}`);
const creates = (body: unknown): boolean => CreateRoom.safeParse(body).success;
const updates = (body: unknown): boolean => UpdateRoom.safeParse(body).success;

describe('Room and RoomMember', () => {
  it('parse a stored room and member', () => {
    const room = {
      id: 'R1',
      title: 'Planning',
      lead_agent_id: null,
      archived_at: null,
      version: 1,
      created_at: '2025-01-01T00:00:00Z',
    };
    expect(Room.parse(room)).toEqual(room);
    const member = {
      room_id: 'R1',
      agent_id: 'A1',
      wake: 'all',
      joined_at: '2025-01-01T00:00:00Z',
    };
    expect(RoomMember.parse(member)).toEqual(member);
  });

  it('reject a bad title, version and wake mode', () => {
    const base = { id: 'R1', lead_agent_id: null, archived_at: null, created_at: 'x' };
    expect(Room.safeParse({ ...base, title: '', version: 1 }).success).toBe(false);
    expect(Room.safeParse({ ...base, title: 'x'.repeat(TITLE_MAX + 1), version: 1 }).success).toBe(
      false,
    );
    expect(Room.safeParse({ ...base, title: 'ok', version: 0 }).success).toBe(false);
    expect(
      RoomMember.safeParse({ room_id: 'R1', agent_id: 'A1', wake: 'never', joined_at: 'x' })
        .success,
    ).toBe(false);
  });
});

describe('CreateRoom', () => {
  it('accepts a room with members and applies the wake default', () => {
    const parsed = CreateRoom.parse({
      title: 'Planning',
      agent_ids: agents(2),
      lead_agent_id: 'A1',
    });
    expect(parsed.wake).toBe('mention');
    expect(creates({ title: 'x'.repeat(TITLE_MAX), agent_ids: agents(ROOM_MAX_AGENTS) })).toBe(
      true,
    );
  });

  it('rejects a bad title', () => {
    expect(creates({ title: '', agent_ids: agents(1) })).toBe(false);
    expect(creates({ title: 'x'.repeat(TITLE_MAX + 1), agent_ids: agents(1) })).toBe(false);
  });

  it('rejects zero, more than ROOM_MAX_AGENTS and duplicate members', () => {
    expect(creates({ title: 't', agent_ids: [] })).toBe(false);
    expect(creates({ title: 't', agent_ids: agents(ROOM_MAX_AGENTS + 1) })).toBe(false);
    expect(creates({ title: 't', agent_ids: ['A1', 'A1'] })).toBe(false);
  });

  it('reports the size, duplicate and lead issues together, as zod 3 did', () => {
    const ids = [...agents(ROOM_MAX_AGENTS), 'A1'];
    const parsed = CreateRoom.safeParse({ title: 't', agent_ids: ids, lead_agent_id: 'A99' });
    expect(parsed.error?.issues.map((i) => [i.path.join('.'), i.code])).toEqual([
      ['agent_ids', 'too_big'],
      ['agent_ids', 'custom'],
      ['lead_agent_id', 'custom'],
    ]);
  });

  it('rejects a lead who is not among the members', () => {
    expect(creates({ title: 't', agent_ids: agents(2), lead_agent_id: 'A9' })).toBe(false);
    // Valid input: the server fills in the lead of a 2+ member room.
    expect(creates({ title: 't', agent_ids: agents(2), lead_agent_id: null })).toBe(true);
  });

  it('rejects unknown fields and a bad wake mode', () => {
    expect(creates({ title: 't', agent_ids: agents(1), extra: 1 })).toBe(false);
    expect(creates({ title: 't', agent_ids: agents(1), wake: 'never' })).toBe(false);
  });
});

describe('UpdateRoom', () => {
  it('accepts any subset of the editable fields', () => {
    expect(updates({ title: 'New' })).toBe(true);
    expect(updates({ lead_agent_id: null })).toBe(true);
    expect(updates({ archived: true })).toBe(true);
  });

  it('rejects an empty body, a bad title and unknown fields', () => {
    expect(updates({})).toBe(false);
    expect(updates({ title: '' })).toBe(false);
    expect(updates({ id: 'R2' })).toBe(false);
  });
});

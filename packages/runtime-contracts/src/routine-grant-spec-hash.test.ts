import { describe, expect, it } from 'vitest';
import { routineSpecHash } from './routine-grant.js';

/** The `spec_hash` that binds a routine grant to its spec (#860 F3, infosec M2 and L3). */
describe('routineSpecHash (M2, L3)', () => {
  const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const base = {
    agent_id: AGENT,
    kind: 'event' as const,
    event_filter: { source: 'room', room_id: 'r1' },
    prompt: 'Summarise the room.',
  };

  it('is the lowercase hex SHA-256 of the UTF-8 JCS form of the four fields', async () => {
    // Pinned by an independent computation (python hashlib over the sorted-key JSON).
    expect(await routineSpecHash({ ...base, event_filter: null, kind: 'schedule' })).toBe(
      '51ecf20ca361c30f4885db7a22f5cd0c3f5df1e6c036a677fc48fb94c69b3e21',
    );
  });

  it('changes with each of agent, kind, event filter and prompt', async () => {
    const h = await routineSpecHash(base);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    for (const over of [
      { agent_id: '01ARZ3NDEKTSV4RRFFQ69G5FAW' },
      { kind: 'schedule' as const },
      { event_filter: { source: 'room', room_id: 'r2' } },
      { event_filter: null },
      { prompt: 'Summarise the room. ' },
      { prompt: 'summarise the room.' },
    ]) {
      expect(await routineSpecHash({ ...base, ...over }), JSON.stringify(over)).not.toBe(h);
    }
  });

  it('ignores key order in the filter, treats a missing filter as null, and does not normalise', async () => {
    const h = await routineSpecHash(base);
    expect(
      await routineSpecHash({ ...base, event_filter: { room_id: 'r1', source: 'room' } }),
    ).toBe(h);
    const without = { agent_id: base.agent_id, kind: base.kind, prompt: base.prompt };
    expect(await routineSpecHash({ ...without, kind: 'schedule' })).toBe(
      await routineSpecHash({ ...without, kind: 'schedule', event_filter: null }),
    );
    // U+00E9 against e + U+0301: the same text to a reader, different bytes, different hash.
    expect(await routineSpecHash({ ...base, prompt: '\u00e9' })).not.toBe(
      await routineSpecHash({ ...base, prompt: 'e\u0301' }),
    );
  });

  it('refuses a lone surrogate instead of hashing a replacement character', async () => {
    await expect(routineSpecHash({ ...base, prompt: '\ud800' })).rejects.toThrow(TypeError);
  });
});

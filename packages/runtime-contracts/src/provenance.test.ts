import { describe, expect, it } from 'vitest';
import { agentMessageEventPayloadSchema } from './agent-message.js';
import {
  MAX_ORIGIN_ENTRIES,
  MAX_ORIGIN_FIELD_CHARS,
  mergeOrigins,
  originField,
  originFieldSchema,
} from './provenance.js';
import { stepStateSchema } from './step-state.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const entry = (host: string, firstSeen: string, via = 'web__fetch') => ({ host, firstSeen, via });

describe('mergeOrigins', () => {
  it('keeps one entry per host with the earliest firstSeen, oldest first', () => {
    const late = entry('a.example', '2026-01-02T00:00:00.000Z', 'late');
    const early = entry('a.example', '2026-01-01T00:00:00.000Z', 'early');
    const other = entry('b.example', '2026-01-01T12:00:00.000Z');
    expect(mergeOrigins([late, other], [early])).toEqual([early, other]);
  });

  it('keeps the earliest entries on overflow', () => {
    const seen = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
    const all = Array.from({ length: MAX_ORIGIN_ENTRIES + 3 }, (_, i) =>
      entry(`h${String(i)}.example`, seen(i)),
    );
    const merged = mergeOrigins([...all].reverse());
    expect(merged).toEqual(all.slice(0, MAX_ORIGIN_ENTRIES));
  });

  it('drops wire-only keys, and treats absent lists as empty', () => {
    const wire = { ...entry('a.example', 't'), $typeName: 'platform.v1.TurnOrigin' };
    expect(mergeOrigins(undefined, [wire])).toEqual([entry('a.example', 't')]);
    expect(mergeOrigins(undefined, [])).toEqual([]);
  });
});

describe('originField', () => {
  it('is empty for no origin, so an event without provenance stays unchanged', () => {
    expect(originField(undefined)).toEqual({});
    expect(originField([])).toEqual({});
    expect(originField([entry('a.example', 't')])).toEqual({ origin: [entry('a.example', 't')] });
  });
});

describe('origin on the wire', () => {
  const message = {
    messageId: ULID,
    userId: ULID,
    senderAgentId: ULID,
    recipientAgentId: ULID,
    threadId: ULID,
    correlationId: ULID,
    idempotencyKey: 'k',
    hop: 0,
    senderTaskId: ULID,
  };

  it('an old agent.message event without origin parses', () => {
    const parsed = agentMessageEventPayloadSchema.parse({ ...message, taint: ['web'] });
    expect(parsed.taint).toEqual(['web']);
    expect(parsed.origin).toBeUndefined();
  });

  it('an agent.message event keeps its origin', () => {
    const origin = [entry('a.example', 't')];
    expect(agentMessageEventPayloadSchema.parse({ ...message, origin }).origin).toEqual(origin);
  });

  it.each([[[{ host: 5 }]], ['nope'], [[entry('a', 't'), 'x']]])(
    'a malformed origin (%j) never fails the parse: origin decides nothing',
    (origin) => {
      const parsed = agentMessageEventPayloadSchema.safeParse({ ...message, origin });
      expect(parsed.success).toBe(true);
      expect(parsed.data?.origin).toBeUndefined();
    },
  );

  it('caps an over-long origin as it is read', () => {
    const many = Array.from({ length: MAX_ORIGIN_ENTRIES + 1 }, (_, i) =>
      entry(`h${String(i)}`, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString()),
    );
    expect(originFieldSchema.parse(many)).toHaveLength(MAX_ORIGIN_ENTRIES);
  });

  it('cuts over-long fields as they are read, so an old event still parses', () => {
    const long = 'x'.repeat(MAX_ORIGIN_FIELD_CHARS + 50);
    const [cut] = originFieldSchema.parse([entry(`${long}a`, long, long)]) ?? [];
    const kept = 'x'.repeat(MAX_ORIGIN_FIELD_CHARS);
    expect(cut).toEqual({ host: kept, firstSeen: kept, via: kept });
  });

  it('counts characters as the Guard does and never leaves half a surrogate pair', () => {
    const host = '\u{1F600}'.repeat(MAX_ORIGIN_FIELD_CHARS + 1);
    const [cut] = originFieldSchema.parse([entry(host, 't')]) ?? [];
    expect(cut?.host).toBe('\u{1F600}'.repeat(MAX_ORIGIN_FIELD_CHARS));
  });

  it('a suspended step state keeps a result block origin', () => {
    const origin = [entry('a.example', 't')];
    const block = { type: 'tool_result', toolUseId: 'u', content: 'c', isError: false, origin };
    const state = stepStateSchema.parse({
      messages: [{ role: 'user', blocks: [block] }],
      pending: [],
      completed: [block],
    });
    expect(state.messages[0]?.blocks[0]).toMatchObject({ origin });
    expect(state.completed?.[0]?.origin).toEqual(origin);
  });
});

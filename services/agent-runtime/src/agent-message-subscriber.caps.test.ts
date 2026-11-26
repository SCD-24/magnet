import { DEFAULT_AGENT_MESSAGE_LIMITS } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { AGENT_MESSAGE_CURSOR_NAME } from './agent-message-subscriber.js';
import {
  RECIPIENT,
  fakeDb,
  fakeTemporal,
  message,
  subscriber,
} from './agent-message-subscriber-harness.js';

describe('agent-message subscriber caps and taint', () => {
  it.each([
    ['untainted', []],
    ['tainted', ['web']],
  ])(
    'caps %s recipient wakes per conversation and records one pause per refused message',
    async (_why, taint) => {
      const limits = { ...DEFAULT_AGENT_MESSAGE_LIMITS, maxWakesPerCorrelation: 2 };
      const msgs = [message(0, taint), message(0, taint), message(0, taint), message(0, taint)];
      const db = fakeDb(msgs);
      const t = fakeTemporal();
      const { sub } = subscriber(db, t, undefined, limits);
      await sub.drain();
      expect(db.tasks.size).toBe(2);
      expect(t.started.size).toBe(2);
      if (taint.length > 0) {
        for (const c of t.calls) expect(c.input).toMatchObject({ taint });
      }
      // Each refused wake is its own message: one pause record per message, none repeated.
      expect(db.dropped.map((d) => [d.reason, d.messageId, d.limit])).toEqual([
        ['wake_limit', msgs[2]?.messageId, 2],
        ['wake_limit', msgs[3]?.messageId, 2],
      ]);
      // Each wake_limit row names only its own recipient.
      expect(db.dropped.map((d) => d.heldAgentIds)).toEqual([[RECIPIENT], [RECIPIENT]]);
      // Reprocessing neither re-drops (one record per message) nor re-counts the existing tasks.
      db.cursors.delete(AGENT_MESSAGE_CURSOR_NAME);
      await sub.drain();
      expect(db.tasks.size).toBe(2);
      expect(db.dropped).toHaveLength(2);
      expect(t.started.size).toBe(2);
    },
  );

  it('D2 a tainted message creates the recipient task with taint on the workflow input', async () => {
    const db = fakeDb([message(1, ['web'])]);
    const t = fakeTemporal();
    await subscriber(db, t).sub.drain();
    expect(db.tasks.size).toBe(1);
    expect(t.calls[0]?.input).toMatchObject({ ownerAgentId: RECIPIENT, taint: ['web'] });
    // The task row records the taint once (inherited_taint, the third to last insert param, before the run id and the sender task id).
    expect([...db.tasks.values()].map((x) => x.params.at(-3))).toEqual([['web']]);
  });

  it('a message origin reaches the woken task input; an old event without one has no key', async () => {
    const origin = [
      { host: 'a.example', firstSeen: '2026-01-01T00:00:00.000Z', via: 'web__fetch' },
    ];
    const old = message(0, ['web']);
    const fresh = message(0, ['web']);
    fresh.payload['origin'] = origin;
    const t = fakeTemporal();
    const { sub } = subscriber(fakeDb([old, fresh]), t);
    await sub.drain();
    expect(t.calls[0]?.input).not.toHaveProperty('origin');
    expect(t.calls[1]?.input).toMatchObject({ taint: ['web'], origin });
  });

  it('D3 an untainted message has no taint key on the woken task input', async () => {
    const t = fakeTemporal();
    await subscriber(fakeDb([message(1), message(1, [])]), t).sub.drain();
    expect(t.calls).toHaveLength(2);
    for (const c of t.calls) expect(c.input).not.toHaveProperty('taint');
  });

  it('D4 a chain A->B->C keeps the taint and hop_limit still drops at maxHops', async () => {
    const { maxHops } = DEFAULT_AGENT_MESSAGE_LIMITS;
    const chain = [message(1, ['web']), message(2, ['web']), message(maxHops + 1, ['web'])];
    const db = fakeDb(chain);
    const t = fakeTemporal();
    await subscriber(db, t).sub.drain();
    expect(t.calls.map((c) => c.input.taint)).toEqual([['web'], ['web']]);
    expect(db.tasks.size).toBe(2);
    expect(db.dropped.map((d) => d.reason)).toEqual(['hop_limit']);
  });
});

import { DEFAULT_AGENT_MESSAGE_LIMITS } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import { AGENT_MESSAGE_CURSOR_NAME } from './agent-message-subscriber.js';
import {
  RECIPIENT,
  SENDER,
  THREAD,
  fakeDb,
  fakeTemporal,
  message,
  subscriber,
  ulid,
} from './agent-message-subscriber-harness.js';

/** A recording logger: only info and warn are read here. */
function recordingLogger() {
  const info = vi.fn();
  const log = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
  return { log, info };
}

describe('agent-message subscriber and an archived thread (#1214)', () => {
  it('starts no task for a direct message whose thread is archived, and logs it with ids only', async () => {
    const m = message(1);
    const db = fakeDb([m], { archivedThreads: [THREAD] });
    const t = fakeTemporal();
    const { log, info } = recordingLogger();
    await subscriber(db, t, undefined, undefined, log).sub.drain();
    expect(db.tasks.size).toBe(0);
    expect(t.start).not.toHaveBeenCalled();
    expect(db.createdEvents()).toBe(0);
    // Handled, not retried: the cursor moves past the event.
    expect(db.cursors.get(AGENT_MESSAGE_CURSOR_NAME)).toBe(m.eventId);
    const [fields] =
      info.mock.calls.find(([f]) => f.event === 'agent_message.thread_archived') ?? [];
    expect(fields).toEqual({
      event: 'agent_message.thread_archived',
      eventId: m.eventId,
      messageId: m.messageId,
      senderAgentId: SENDER,
      recipientAgentId: RECIPIENT,
    });
  });

  it('skips a reply into an archived thread the same way', async () => {
    const m = message(1);
    m.payload = { ...m.payload, inReplyTo: ulid(), senderThreadId: THREAD };
    const db = fakeDb([m], { archivedThreads: [THREAD] });
    const t = fakeTemporal();
    await subscriber(db, t).sub.drain();
    expect(db.tasks.size).toBe(0);
    expect(t.start).not.toHaveBeenCalled();
  });

  it('delivers when the thread has a state row that is not archived, or none', async () => {
    const live = fakeDb([message()]);
    const t = fakeTemporal();
    await subscriber(live, t).sub.drain();
    expect(live.tasks.size).toBe(1);
    const other = fakeDb([message()], { archivedThreads: [ulid()] });
    await subscriber(other, t).sub.drain();
    expect(other.tasks.size).toBe(1);
  });

  it('a room message is checked on the task insert only (its thread is the room), never by the early check', async () => {
    const m = message();
    m.payload = { ...m.payload, roomId: THREAD };
    const db = fakeDb([m], { archivedThreads: [THREAD] });
    const { log, info } = recordingLogger();
    await subscriber(db, fakeTemporal(), undefined, undefined, log).sub.drain();
    // Archived at the insert (#1214 L1): no task; the early check did not run.
    expect(db.tasks.size).toBe(0);
    const events = info.mock.calls.map(([f]) => (f as { event?: string }).event);
    expect(events).toContain('task.thread_archived');
    expect(events).not.toContain('agent_message.thread_archived');
    const live = fakeDb([{ ...m }]);
    await subscriber(live, fakeTemporal()).sub.drain();
    expect(live.tasks.size).toBe(1);
  });

  it('retries, not consumes, when the archive read fails', async () => {
    vi.useFakeTimers();
    try {
      const m = message();
      const db = fakeDb([m], { failArchiveRead: true });
      const t = fakeTemporal();
      const { sub } = subscriber(db, t);
      await sub.drain();
      expect(db.tasks.size).toBe(0);
      expect(db.cursors.has(AGENT_MESSAGE_CURSOR_NAME)).toBe(false);
      await sub.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks the archive before the hop cap, text and recipient lookups', async () => {
    const m = message(DEFAULT_AGENT_MESSAGE_LIMITS.maxHops + 1);
    const db = fakeDb([m], { archivedThreads: [THREAD], withText: false });
    const getAgent = vi.fn();
    await subscriber(db, fakeTemporal(), getAgent).sub.drain();
    expect(getAgent).not.toHaveBeenCalled();
    expect(db.dropped).toHaveLength(0);
    expect(db.sql.some((s) => s.includes('FROM runtime.agent_message'))).toBe(false);
  });
});

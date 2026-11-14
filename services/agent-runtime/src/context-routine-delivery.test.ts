import { describe, expect, it, vi } from 'vitest';
import { fakePool } from '@magnet/db/testing';
import { routineDelivery } from './context-routine-delivery.js';
import { AGENT, USER } from './activities-fixtures.js';

const ROUTINE = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const NEW_THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB3';

const isRoutine = (sql: string) => sql.includes('FROM scheduling.routine');
const isMember = (sql: string) => sql.includes('FROM runtime.room_member');
const isThreads = (sql: string) => sql.includes('event_log.event');

type Routine = { name: string; delivery: string; delivery_room_id: string | null };

/** Delivery for ROUTINE given its row, the agent's membership and its latest 1:1 thread. */
function resolve(
  routine: Routine | undefined,
  opts: { member?: boolean; thread?: string; fail?: Error } = {},
) {
  const { pool, calls } = fakePool({
    handler: (sql) => {
      if (opts.fail !== undefined) return opts.fail;
      if (isRoutine(sql)) return routine === undefined ? [] : [routine];
      if (isMember(sql)) return opts.member === true ? [{ room_id: ROOM }] : [];
      if (isThreads(sql)) {
        const at = new Date();
        return opts.thread === undefined
          ? []
          : [{ thread_id: opts.thread, last_event_id: 'e', last_activity_at: at }];
      }
      return undefined;
    },
  });
  const logger = { warn: vi.fn() };
  const deps = { pool, logger, newId: () => NEW_THREAD };
  const out = routineDelivery(deps, { userId: USER, agentId: AGENT }, ROUTINE);
  return { out, calls, logger };
}

const chat = { name: 'Daily digest', delivery: 'chat', delivery_room_id: null };
const room = { name: 'Daily digest', delivery: 'room', delivery_room_id: ROOM };

describe('routineDelivery', () => {
  it('chat delivery posts to the latest 1:1 thread with the agent', async () => {
    const { out } = resolve(chat, { thread: THREAD });
    await expect(out).resolves.toEqual({
      routineDelivery: {
        kind: 'chat',
        threadId: THREAD,
        routineId: ROUTINE,
        routineName: 'Daily digest',
      },
    });
  });

  it('chat delivery with no 1:1 thread opens a new one', async () => {
    const { out } = resolve(chat);
    expect((await out).routineDelivery).toMatchObject({ kind: 'chat', threadId: NEW_THREAD });
  });

  it('room delivery posts to the room while the agent is a member', async () => {
    const { out, calls } = resolve(room, { member: true });
    await expect(out).resolves.toEqual({
      routineDelivery: {
        kind: 'room',
        threadId: ROOM,
        roomId: ROOM,
        routineId: ROUTINE,
        routineName: 'Daily digest',
      },
    });
    expect(calls.find((c) => isMember(c.sql))?.params).toEqual([ROOM, AGENT]);
  });

  it('room delivery is absent once the agent left the room', async () => {
    const { out } = resolve(room, { member: false });
    await expect(out).resolves.toEqual({});
  });

  it('runs-only delivery and a deleted routine are absent', async () => {
    await expect(resolve({ ...chat, delivery: 'runs' }).out).resolves.toEqual({});
    await expect(resolve(undefined).out).resolves.toEqual({});
  });

  it('a failed lookup is logged and leaves the delivery absent', async () => {
    const { out, logger } = resolve(chat, { fail: new Error('boom') });
    await expect(out).resolves.toEqual({});
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'routine.delivery.lookup_failed', routineId: ROUTINE }),
      expect.any(String),
    );
  });
});

import { Code, ConnectError } from '@connectrpc/connect';
import { createLogger } from '@magnet/service-kit';
import { EventEmitter } from 'node:events';
import { vi, type Mock } from 'vitest';
import { fakePool } from '@magnet/db/testing';
import type { ListenClient } from './listener.js';
import { SELECT_ACTIVE_PAUSE } from './room-pause-state.js';
import { createSubscriber } from './subscriber.js';

export const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
export const TARGET = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
export const EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
export const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
export const LATER_EVENTS = ['01ARZ3NDEKTSV4RRFFQ69G5FB0', '01ARZ3NDEKTSV4RRFFQ69G5FB1'];
const SAVE_CURSOR_SQL = 'INSERT INTO runtime.subscription_cursor';
const logger = createLogger('test', 'silent');

/** The room the message's thread is, read on every pass (mutable between passes). */
export interface FakeRoom {
  lead: string | null;
  archived: boolean;
  members: string[];
}

/** Rows the room reads of loadRoom answer with; undefined for any other query. */
function roomRows(text: string, room: FakeRoom | undefined): object[] | undefined {
  if (room === undefined) return undefined;
  if (text.includes('FROM runtime.room WHERE')) {
    return [{ lead_agent_id: room.lead, archived_at: room.archived ? 'then' : null }];
  }
  if (text.includes('FROM runtime.room_member')) {
    return room.members.map((agent_id) => ({ agent_id, wake: 'all' }));
  }
  return undefined;
}

export function setup(
  payload: object,
  start: Mock = vi.fn().mockResolvedValue({}),
  archived: { agentId?: boolean; handles?: string[]; defaultAgent?: boolean } = {},
  opts: {
    eventIds?: string[];
    listen?: ListenClient;
    room?: FakeRoom;
    /** The room.paused event id the pause read answers (a function may throw); unset: not paused. */
    paused?: string | (() => string | undefined);
  } = {},
) {
  const rows = (opts.eventIds ?? [EVENT]).map((id) => ({ id, user_id: USER, payload }));
  let cursor: unknown;
  let taskInserts = 0;
  const { pool, calls } = fakePool({
    handler: (text, params) => {
      const room = roomRows(text, opts.room);
      if (room !== undefined) return room;
      if (text === SELECT_ACTIVE_PAUSE) {
        const id = typeof opts.paused === 'function' ? opts.paused() : opts.paused;
        return id === undefined ? [] : [{ id }];
      }
      if (text.includes('FROM event_log.event')) return rows;
      // ON CONFLICT DO NOTHING: only the first insert of the (event, agent) task returns a row.
      if (text.startsWith('INSERT INTO runtime.task'))
        return taskInserts++ === 0 ? [{ id: TASK }] : [];
      if (text.startsWith(SAVE_CURSOR_SQL)) cursor = params[1];
      if (text.includes('FROM runtime.subscription_cursor') && cursor !== undefined) {
        return [{ last_event_id: cursor }];
      }
      return [];
    },
  });
  const notFound = (): Promise<never> => Promise.reject(new ConnectError('x', Code.NotFound));
  const agents = {
    // The registry answers NotFound for an archived agent, exactly as for an unknown one.
    getAgent: vi.fn(() =>
      archived.agentId === true
        ? notFound()
        : Promise.resolve({ id: 'byTarget', definitionVersion: '1' }),
    ),
    resolveHandle: vi.fn((r: { handle: string }) =>
      r.handle === 'ghost' || archived.handles?.includes(r.handle) === true
        ? notFound()
        : Promise.resolve({ id: `h-${r.handle}` }),
    ),
    getDefaultAgent: vi.fn(() =>
      archived.defaultAgent === true ? notFound() : Promise.resolve({ id: 'default' }),
    ),
  };
  const sub = createSubscriber({
    pool,
    listenClientFactory: () =>
      opts.listen === undefined
        ? Promise.reject(new Error('unused'))
        : Promise.resolve(opts.listen),
    agents,
    temporal: { workflow: { start } },
    logger,
    newId: () => TASK,
  });
  const createdEvents = (): number =>
    calls.filter((c) => c.sql.includes('INSERT INTO event_log.event')).length;
  return {
    sub,
    agents,
    start,
    createdEvents,
    taskGoals: (): unknown[] =>
      calls.filter((c) => c.sql.startsWith('INSERT INTO runtime.task')).map((c) => c.params?.[2]),
    get sql(): string[] {
      return calls.map((c) => c.sql);
    },
    taskOwners: (): unknown[] =>
      calls.filter((c) => c.sql.startsWith('INSERT INTO runtime.task')).map((c) => c.params?.[1]),
    createdBodies: (): unknown[] =>
      calls
        .filter(
          (c) => c.sql.includes('INSERT INTO event_log.event') && c.params?.[2] === 'task.created',
        )
        .map((c) => JSON.parse(String(c.params?.[3])) as unknown),
    taskInsert: () => calls.find((c) => c.sql.startsWith('INSERT INTO runtime.task')),
    eventReads: (): number =>
      calls.filter((c) => c.sql.includes('FROM event_log.event') && c.sql !== SELECT_ACTIVE_PAUSE)
        .length,
    heldWakes: (): unknown[] =>
      calls
        .filter((c) => c.sql.includes("'room.wake_held'") && c.sql.startsWith('INSERT'))
        .map((c) => JSON.parse(String(c.params?.[1])) as unknown),
    cursorSaves: (): unknown[] =>
      calls.filter((c) => c.sql.startsWith(SAVE_CURSOR_SQL)).map((c) => c.params?.[1]),
  };
}

/** A LISTEN connection that delivers notifications on demand. */
export function fakeListen(): ListenClient & { notify(payload: string): void } {
  const emitter = new EventEmitter();
  return {
    query: () => Promise.resolve(undefined),
    on: (event, listener) => emitter.on(event, listener),
    end: () => Promise.resolve(),
    notify: (payload) => emitter.emit('notification', { channel: 'event_log', payload }),
  };
}

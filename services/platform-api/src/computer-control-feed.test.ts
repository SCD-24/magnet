import { EventEmitter } from 'node:events';
import { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTROL_CHANGED_EVENT, createPgControlFeed } from './computer-control-feed.js';
import type { ControlSignal } from './computer-control-feed.js';
import { INPUT_CHANNEL } from './computer-view-store.js';

/** The rows the event read returns; each test sets them. */
const readRow = vi.hoisted(() => vi.fn());
const query = vi.hoisted(() =>
  vi.fn(async (sql: string, params: unknown[]) => {
    const row: unknown = await readRow(sql, params);
    return { rows: row === undefined ? [] : [row] };
  }),
);
vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => unknown) => fn({ query }),
}));

const USER = ulid();
const OTHER_USER = ulid();
const AGENT = ulid();
const OTHER_AGENT = ulid();

class FakeClient extends EventEmitter {
  queries: string[] = [];
  ended = false;
  connect = (): Promise<void> => Promise.resolve();
  query = (sql: string): Promise<void> => {
    this.queries.push(sql);
    return Promise.resolve();
  };
  end = (): Promise<void> => {
    this.ended = true;
    return Promise.resolve();
  };
}

/** Every collaborator is an already-resolved promise, so one macrotask turn drains the chain. */
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));
const logger = createLogger('test', 'silent');

describe('control feed', () => {
  let client: FakeClient;
  const open = () => {
    client = new FakeClient();
    const feed = createPgControlFeed({
      pool: {} as pg.Pool,
      logger,
      listenClientFactory: () => client as unknown as pg.Client,
    });
    if (feed === undefined) throw new Error('feed expected');
    return feed;
  };
  const note = (channel: string, payload: unknown): void => {
    client.emit('notification', { channel, payload: JSON.stringify(payload) });
  };

  beforeEach(() => {
    readRow.mockReset();
    query.mockClear();
  });

  it('is absent without a database url or listener', () => {
    expect(createPgControlFeed({ pool: {} as pg.Pool, logger })).toBeUndefined();
  });

  it('listens on the event log and the input channel', async () => {
    const feed = open();
    await settle();
    expect(client.queries).toEqual(['LISTEN event_log', `LISTEN ${INPUT_CHANNEL}`]);
    await feed.close();
    expect(client.ended).toBe(true);
  });

  it('passes the new lock of a computer.control_changed event to that desktop only', async () => {
    const feed = open();
    const mine: ControlSignal[] = [];
    const other: ControlSignal[] = [];
    const stranger: ControlSignal[] = [];
    feed.subscribe(USER, AGENT, (s) => mine.push(s));
    feed.subscribe(USER, OTHER_AGENT, (s) => other.push(s));
    feed.subscribe(OTHER_USER, AGENT, (s) => stranger.push(s));
    await settle();
    readRow.mockResolvedValue({
      type: CONTROL_CHANGED_EVENT,
      payload: { agent_id: AGENT, to: 'agent' },
    });
    note('event_log', { id: ulid(), user_id: USER });
    await settle();
    expect([mine, other, stranger]).toEqual([[{ to: 'agent' }], [], []]);
    await feed.close();
  });

  it('ignores other events and notes for users without a stream', async () => {
    const feed = open();
    const got: ControlSignal[] = [];
    feed.subscribe(USER, AGENT, (s) => got.push(s));
    await settle();
    readRow.mockResolvedValue({ type: 'agent.message', payload: {} });
    note('event_log', { id: ulid(), user_id: USER });
    note('event_log', { id: ulid(), user_id: OTHER_USER });
    await settle();
    expect(got).toEqual([]);
    expect(readRow).toHaveBeenCalledTimes(1);
    await feed.close();
  });

  it('reads only the type, and the payload of a control change, without the message join', async () => {
    const feed = open();
    feed.subscribe(USER, AGENT, () => undefined);
    await settle();
    const id = ulid();
    note('event_log', { id, user_id: USER });
    await settle();
    const [sql, params] = query.mock.calls[0] ?? [];
    expect(params).toEqual([id, CONTROL_CHANGED_EVENT]);
    expect(sql).not.toContain('agent_message');
    expect(sql).toContain('CASE WHEN type = $2 THEN payload END');
    await feed.close();
  });

  it('asks every stream of the user to re-check when the event is not visible', async () => {
    const feed = open();
    const got: ControlSignal[] = [];
    feed.subscribe(USER, AGENT, (s) => got.push(s));
    await settle();
    readRow.mockResolvedValue(undefined);
    note('event_log', { id: ulid(), user_id: USER });
    await settle();
    expect(got).toEqual([{}]);
    await feed.close();
  });

  it('signals a holder change of the desktop without a lock', async () => {
    const feed = open();
    const got: ControlSignal[] = [];
    feed.subscribe(USER, AGENT, (s) => got.push(s));
    await settle();
    note(INPUT_CHANNEL, { user_id: USER, agent_id: AGENT });
    note(INPUT_CHANNEL, { user_id: USER, agent_id: OTHER_AGENT });
    await settle();
    expect(got).toEqual([{}]);
    await feed.close();
  });

  it('asks every stream of the user to re-check when the event cannot be read', async () => {
    const feed = open();
    const got: ControlSignal[] = [];
    feed.subscribe(USER, AGENT, (s) => got.push(s));
    await settle();
    readRow.mockRejectedValue(new Error('db down'));
    note('event_log', { id: ulid(), user_id: USER });
    await settle();
    expect(got).toEqual([{}]);
    await feed.close();
  });

  it('stops signalling an unsubscribed handler', async () => {
    const feed = open();
    const got: ControlSignal[] = [];
    const off = feed.subscribe(USER, AGENT, (s) => got.push(s));
    await settle();
    off();
    note(INPUT_CHANNEL, { user_id: USER, agent_id: AGENT });
    await settle();
    expect(got).toEqual([]);
    await feed.close();
  });
});

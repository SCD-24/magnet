import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asTenant, dbUrl, fixture, inTx, randomUlid } from './__fixtures__/db.js';
import {
  AGENT_SQL,
  ARCHIVE_AGENT_SQL,
  ARCHIVE_ROOM_SQL,
  COUNT_SQL,
  DELETE_USER_SQL,
  INSERT_SQL,
  PURGE_AGENT_SQL,
  PURGE_ROOM_SQL,
  ROOM_SQL,
  USER_SQL,
  WORKER,
  evt,
} from './__fixtures__/decision-record.js';

const user = fixture('RW');
const lead = fixture('RA');
const WAIT_MS = 10_000;

async function open(): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: dbUrl });
  await c.connect();
  return c;
}

async function begin(c: pg.Client, role?: string): Promise<void> {
  await c.query('BEGIN');
  await asTenant(c, user);
  if (role) await c.query('SET LOCAL ROLE ' + role);
}

async function committed(c: pg.Client, sql: string, params: unknown[]): Promise<void> {
  await begin(c);
  await c.query(sql, params);
  await c.query('COMMIT');
}

async function waitForLockQueue(probe: pg.Client): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const res = await probe.query(
      "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
    );
    if ((res.rowCount ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('no session is waiting on an advisory lock');
}

async function stored(probe: pg.Client, thread: string): Promise<number> {
  await begin(probe);
  const res = await probe.query<{ n: number }>(COUNT_SQL, [[thread]]);
  await probe.query('COMMIT');
  return res.rows[0]?.n ?? -1;
}

async function purge(
  c: pg.Client,
  kind: 'agent' | 'room',
  id: string,
  event: string,
): Promise<pg.QueryResult<{ outcome: string }>> {
  await begin(c, kind === 'agent' ? 'registry_service' : 'platform_api_rooms');
  return c.query<{ outcome: string }>(kind === 'agent' ? PURGE_AGENT_SQL : PURGE_ROOM_SQL, [
    id,
    event,
  ]);
}

describe.skipIf(!dbUrl)('runtime.decision_record against the purges (0353, integration)', () => {
  let probe: pg.Client;
  let writer: pg.Client;
  let purger: pg.Client;

  beforeAll(async () => {
    await inTx(async () => undefined);
    [probe, writer, purger] = [await open(), await open(), await open()];
    await committed(probe, USER_SQL, [user, 'dr-' + user]);
    await committed(probe, AGENT_SQL, [lead, user, 'active']);
  });

  afterAll(async () => {
    for (const c of [writer, purger]) await c.query('ROLLBACK').catch(() => undefined);
    await begin(probe);
    await probe.query('DELETE FROM runtime.decision_record WHERE user_id = $1', [user]);
    await probe.query('SET LOCAL ROLE registry_owner');
    await probe.query('DELETE FROM registry.agent WHERE owner_id = $1', [user]);
    await probe.query('RESET ROLE');
    await probe.query(DELETE_USER_SQL, [user]);
    await probe.query('COMMIT');
    for (const c of [probe, writer, purger]) await c.end();
  });

  async function write(thread: string, agent: string): Promise<void> {
    await writer.query(INSERT_SQL, [randomUlid(), user, thread, agent, 'racing', []]);
  }

  it('removes a record the worker inserted before an agent purge, which waits for it', async () => {
    const agent = fixture('R1');
    const thread = fixture('R2');
    await committed(probe, AGENT_SQL, [agent, user, 'active']);
    await begin(writer, WORKER);
    await write(thread, agent);
    await committed(probe, ARCHIVE_AGENT_SQL, [agent]);
    const purged = purge(purger, 'agent', agent, evt(31));
    await waitForLockQueue(probe);
    await writer.query('COMMIT');
    expect((await purged).rows[0]?.outcome).toBe('deleted');
    await purger.query('COMMIT');
    expect(await stored(probe, thread)).toBe(0);
  });

  it('refuses a record that waited for an agent purge once the purge committed', async () => {
    const agent = fixture('R3');
    const thread = fixture('R4');
    await committed(probe, AGENT_SQL, [agent, user, 'active']);
    await committed(probe, ARCHIVE_AGENT_SQL, [agent]);
    expect((await purge(purger, 'agent', agent, evt(32))).rows[0]?.outcome).toBe('deleted');
    await begin(writer, WORKER);
    const refused = expect(write(thread, agent)).rejects.toMatchObject({ code: '42501' });
    await waitForLockQueue(probe);
    await purger.query('COMMIT');
    await refused;
    await writer.query('ROLLBACK');
    expect(await stored(probe, thread)).toBe(0);
  });

  it('removes a record the worker inserted before a room purge, which waits for it', async () => {
    const room = fixture('R5');
    await committed(probe, ROOM_SQL, [room, user, null]);
    await begin(writer, WORKER);
    await write(room, lead);
    await committed(probe, ARCHIVE_ROOM_SQL, [room]);
    const purged = purge(purger, 'room', room, evt(33));
    await waitForLockQueue(probe);
    await writer.query('COMMIT');
    expect((await purged).rows[0]?.outcome).toBe('deleted');
    await purger.query('COMMIT');
    expect(await stored(probe, room)).toBe(0);
  });

  it('refuses a record that waited for a room purge, and any record for the purged room', async () => {
    const room = fixture('R6');
    await committed(probe, ROOM_SQL, [room, user, null]);
    await committed(probe, ARCHIVE_ROOM_SQL, [room]);
    expect((await purge(purger, 'room', room, evt(34))).rows[0]?.outcome).toBe('deleted');
    await begin(writer, WORKER);
    const waiting = expect(write(room, lead)).rejects.toMatchObject({
      constraint: 'decision_record_room_live',
    });
    await waitForLockQueue(probe);
    await purger.query('COMMIT');
    await waiting;
    await writer.query('ROLLBACK');
    await begin(writer, WORKER);
    await expect(write(room, lead)).rejects.toMatchObject({
      constraint: 'decision_record_room_live',
    });
    await writer.query('ROLLBACK');
    expect(await stored(probe, room)).toBe(0);
  });
});

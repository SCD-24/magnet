/**
 * Live-view ticket redemption and viewer cap over real Postgres with two store instances (two
 * Platform API replicas): a ticket redeems once across both, the cap holds under concurrent
 * opens, and a viewer that stops heartbeating stops counting.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it.
 */
import { createPool, migrate, withUserContext } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INPUT_CHANNEL, createPgLiveViewStore } from './computer-view-store.js';

const databaseUrl = process.env.DATABASE_URL;
const MAX = 3;
const LIVE_MS = 400;
const PAST_LIVE_MS = 600;
const TICKET_TTL_S = 60;
const VIEWERS = 4;
const REPLICAS = 2;
const ROLE = 'platform_api_computer';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const GRANT_LEFT_SQL = `SELECT extract(epoch FROM renew_until - now())::float8 AS left
  FROM computer.control_grant WHERE agent_id = $1`;
const LAPSE_SQL = `UPDATE computer.control_grant SET renew_until = now() - interval '1 second'
  WHERE agent_id = $1`;
const GRANT_SECONDS = 80;
/** Ages viewer rows as if their last heartbeat was `$2` seconds ago. */
const AGE_SQL = `UPDATE computer.view_session SET last_seen_at = now() - make_interval(secs => $2)
  WHERE session_id = ANY($1::text[])`;
/** Sent after the store's own notifications; Postgres delivers them in commit order. */
const SENTINEL = JSON.stringify({ sentinel: true });
const nowS = (): number => Math.floor(Date.now() / 1000);

describe.skipIf(databaseUrl === undefined)('live view store (requires DATABASE_URL)', () => {
  const user = ulid();
  const agent = ulid();
  /** Used only by the input test, so sessions leaked by other tests never count against MAX. */
  const inputAgent = ulid();
  /** Another tenant, for the take-over grant isolation test. */
  const other = ulid();
  const otherAgent = ulid();
  let admin: pg.Pool;
  const pools: pg.Pool[] = [];

  const replica = (): ReturnType<typeof createPgLiveViewStore> => {
    const pool = createPool(databaseUrl ?? '');
    pool.on('connect', (c) => void c.query(`SET ROLE ${ROLE}`));
    pools.push(pool);
    return createPgLiveViewStore(pool, { liveMs: LIVE_MS });
  };

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await withUserContext(admin, user, async (c) => {
      await c.query(USER_SQL, [user, `lv-${user}`]);
      await c.query(AGENT_SQL, [agent, user]);
      await c.query(AGENT_SQL, [inputAgent, user]);
    });
    await withUserContext(admin, other, async (c) => {
      await c.query(USER_SQL, [other, `lv-${other}`]);
      await c.query(AGENT_SQL, [otherAgent, other]);
    });
  });

  afterAll(async () => {
    await Promise.all([...pools, admin].map((p) => p.end()));
  });

  it('redeems one ticket exactly once when both replicas race for it', async () => {
    const [a, b] = [replica(), replica()];
    const nonce = ulid();
    const exp = nowS() + TICKET_TTL_S;
    const results = await Promise.all([
      a.redeemTicket(user, nonce, exp, nowS()),
      b.redeemTicket(user, nonce, exp, nowS()),
      a.redeemTicket(user, nonce, exp, nowS()),
      b.redeemTicket(user, nonce, exp, nowS()),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('refuses an expired ticket', async () => {
    const store = replica();
    expect(await store.redeemTicket(user, ulid(), nowS() - 1, nowS())).toBe(false);
  });

  it('admits exactly the cap across replicas under concurrent opens', async () => {
    const stores = Array.from({ length: REPLICAS }, replica);
    const ids = Array.from({ length: VIEWERS }, () => ulid());
    const results = await Promise.all(
      ids.map((id, i) => stores[i % REPLICAS]?.openSession(user, agent, id, MAX)),
    );
    expect(results.filter(Boolean)).toHaveLength(MAX);
    const admitted = ids.filter((_, i) => results[i]);
    await Promise.all(admitted.map((id) => stores[0]?.closeSession(user, id)));
    // A freed slot is reusable.
    const reused = ulid();
    expect(await stores[1]?.openSession(user, agent, reused, MAX)).toBe(true);
    await stores[1]?.closeSession(user, reused);
  });

  it('stops counting a viewer that stopped heartbeating', async () => {
    const store = replica();
    const quiet = Array.from({ length: MAX }, () => ulid());
    for (const id of quiet) expect(await store.openSession(user, agent, id, MAX)).toBe(true);
    const extra = ulid();
    expect(await store.openSession(user, agent, extra, MAX)).toBe(false);
    await withUserContext(admin, user, async (c) => c.query(AGE_SQL, [quiet, PAST_LIVE_MS / 1000]));
    expect(await store.openSession(user, agent, extra, MAX)).toBe(true);
    // A heartbeating viewer keeps its slot; one that was pruned reports it is gone.
    expect(await store.touchSession(user, extra)).toBe(true);
    await store.closeSession(user, extra);
    expect(await store.touchSession(user, extra)).toBe(false);
    await Promise.all(quiet.map((id) => store.closeSession(user, id)));
  });

  it('records the one tab that took input, shares it across replicas, and clears it on hand back', async () => {
    const [a, b] = [replica(), replica()];
    const tabs = [ulid(), ulid()];
    for (const id of tabs) expect(await a.openSession(user, inputAgent, id, MAX)).toBe(true);
    const [first, second] = tabs as [string, string];
    expect([await a.holdsInput(user, first), await a.holdsInput(user, second)]).toEqual([
      false,
      false,
    ]);
    await a.claimInput(user, inputAgent, first);
    expect([await b.holdsInput(user, first), await b.holdsInput(user, second)]).toEqual([
      true,
      false,
    ]);
    // A later take over by the other tab moves the hold; it is never held by both.
    await b.claimInput(user, inputAgent, second);
    expect([await a.holdsInput(user, first), await a.holdsInput(user, second)]).toEqual([
      false,
      true,
    ]);
    // A client that names no tab marks every tab as holding input.
    await a.claimInput(user, inputAgent, undefined);
    expect([await b.holdsInput(user, first), await b.holdsInput(user, second)]).toEqual([
      true,
      true,
    ]);
    await b.releaseInput(user, inputAgent);
    expect([await a.holdsInput(user, first), await a.holdsInput(user, second)]).toEqual([
      false,
      false,
    ]);
    await Promise.all(tabs.map((id) => a.closeSession(user, id)));
  });

  it('adopts a reconnected tab only when no live tab holds input', async () => {
    const store = replica();
    const holder = ulid();
    const late = ulid();
    await store.openSession(user, agent, holder, MAX);
    await store.openSession(user, agent, late, MAX);
    await store.claimInput(user, agent, holder);
    expect(await store.adoptInput(user, agent, late)).toBe(false);
    expect(await store.holdsInput(user, late)).toBe(false);
    // The holder's stream drops: its row goes, the reconnecting tab takes over the hold.
    await store.closeSession(user, holder);
    expect(await store.adoptInput(user, agent, late)).toBe(true);
    expect(await store.holdsInput(user, late)).toBe(true);
    await store.releaseInput(user, agent);
    await store.closeSession(user, late);
    expect(await store.holdsInput(user, late)).toBe(false);
  });

  it('renews only an unexpired take-over grant of the same user', async () => {
    const [a, b] = [replica(), replica()];
    const left = async (): Promise<number | undefined> =>
      withUserContext(
        admin,
        user,
        async (c) => (await c.query<{ left: number }>(GRANT_LEFT_SQL, [agent])).rows[0]?.left,
      );
    expect(await a.renewGrant(user, agent)).toBe(false);
    await a.openGrant(user, agent);
    expect(await left()).toBeGreaterThan(GRANT_SECONDS - 5);
    expect(await b.renewGrant(user, agent)).toBe(true);
    expect(await left()).toBeLessThanOrEqual(GRANT_SECONDS);
    // Another tenant can neither see nor extend it, nor open a grant on an agent it does not own.
    expect(await b.renewGrant(other, agent)).toBe(false);
    await expect(b.openGrant(other, agent)).rejects.toThrow();
    // A lapsed grant stays lapsed: only a new take over opens it again.
    await withUserContext(admin, user, async (c) => c.query(LAPSE_SQL, [agent]));
    expect(await a.renewGrant(user, agent)).toBe(false);
    expect(await left()).toBeLessThan(0);
    await a.openGrant(user, agent);
    expect(await a.renewGrant(user, agent)).toBe(true);
    await b.endGrant(user, agent);
    expect(await a.renewGrant(user, agent)).toBe(false);
    // The other tenant's own grant is untouched by this user's hand back.
    await b.openGrant(other, otherAgent);
    await a.endGrant(user, otherAgent);
    expect(await a.renewGrant(other, otherAgent)).toBe(true);
    await a.endGrant(other, otherAgent);
  });

  it("gives the runtime's role no access to take-over grants", async () => {
    const r = await admin.query<{ any: boolean }>(
      `SELECT has_table_privilege('computer_service', 'computer.control_grant',
         'SELECT, INSERT, UPDATE, DELETE') AS any`,
    );
    expect(r.rows[0]?.any).toBe(false);
  });

  it('announces an input change on the computer_input channel', async () => {
    const store = replica();
    const listener = createPool(databaseUrl ?? '');
    pools.push(listener);
    const client = await listener.connect();
    const got: string[] = [];
    const sentinel = new Promise<void>((resolve) =>
      client.on('notification', (m) => {
        got.push(m.payload ?? '');
        if (m.payload === SENTINEL) resolve();
      }),
    );
    await client.query(`LISTEN ${INPUT_CHANNEL}`);
    await store.claimInput(user, agent, ulid());
    await store.releaseInput(user, agent);
    await admin.query('SELECT pg_notify($1, $2)', [INPUT_CHANNEL, SENTINEL]);
    await sentinel;
    client.release();
    expect(got.map((p) => JSON.parse(p))).toEqual([
      { user_id: user, agent_id: agent },
      { user_id: user, agent_id: agent },
      { sentinel: true },
    ]);
  });
});

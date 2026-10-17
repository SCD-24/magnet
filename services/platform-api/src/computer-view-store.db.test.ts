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
import { createPgLiveViewStore } from './computer-view-store.js';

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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const nowS = (): number => Math.floor(Date.now() / 1000);

describe.skipIf(databaseUrl === undefined)('live view store (requires DATABASE_URL)', () => {
  const user = ulid();
  const agent = ulid();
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
    await sleep(PAST_LIVE_MS);
    expect(await store.openSession(user, agent, extra, MAX)).toBe(true);
    // A heartbeating viewer keeps its slot; one that was pruned reports it is gone.
    expect(await store.touchSession(user, extra)).toBe(true);
    await store.closeSession(user, extra);
    expect(await store.touchSession(user, extra)).toBe(false);
    await Promise.all(quiet.map((id) => store.closeSession(user, id)));
  });
});

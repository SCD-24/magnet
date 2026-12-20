import { withUserContext } from '@magnet/db';
import type pg from 'pg';

export const VIEW_SESSION_LIVE_MS = 30_000;
export const VIEW_HEARTBEAT_MS = 10_000;
export const TICKET_PRUNE_GRACE_SECONDS = 120;
const STALE_WINDOWS = 10;

export interface LiveViewStore {
  redeemTicket(
    userId: string,
    nonce: string,
    expSeconds: number,
    nowSeconds: number,
  ): Promise<boolean>;
  openSession(userId: string, agentId: string, sessionId: string, max: number): Promise<boolean>;
  touchSession(userId: string, sessionId: string): Promise<boolean>;
  closeSession(userId: string, sessionId: string): Promise<void>;
  claimInput(userId: string, agentId: string, viewerId: string | undefined): Promise<void>;
  releaseInput(userId: string, agentId: string): Promise<void>;
  holdsInput(userId: string, sessionId: string): Promise<boolean>;
  adoptInput(userId: string, agentId: string, sessionId: string): Promise<boolean>;
  openGrant(userId: string, agentId: string): Promise<void>;
  renewGrant(userId: string, agentId: string): Promise<boolean>;
  endGrant(userId: string, agentId: string): Promise<void>;
}

export const CONTROL_GRANT_SECONDS = 80;

export const INPUT_CHANNEL = 'computer_input';

export interface PgLiveViewStoreOptions {
  liveMs?: number | undefined;
}

interface Redemption {
  userId: string;
  nonce: string;
  expSeconds: number;
  nowSeconds: number;
}

interface Opening {
  userId: string;
  agentId: string;
  sessionId: string;
  max: number;
}

const REDEEM_SQL = `INSERT INTO computer.view_ticket_redemption (nonce, user_id, expires_at)
  SELECT $1::text, $2::text, to_timestamp($3::double precision)
  WHERE $3::double precision > $4::double precision
  ON CONFLICT (nonce) DO NOTHING
  RETURNING nonce`;
const PRUNE_TICKETS_SQL = `DELETE FROM computer.view_ticket_redemption
  WHERE expires_at < to_timestamp($1::double precision)`;
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))';
const PRUNE_SESSIONS_SQL = `DELETE FROM computer.view_session
  WHERE agent_id = $1 AND last_seen_at < now() - make_interval(secs => $2::double precision)`;
const COUNT_SQL = `SELECT count(*)::int AS live FROM computer.view_session
  WHERE agent_id = $1 AND session_id <> $3
    AND last_seen_at > now() - make_interval(secs => $2::double precision)`;
const OPEN_SQL = `INSERT INTO computer.view_session (session_id, user_id, agent_id)
  VALUES ($1::text, $2::text, $3::text)
  ON CONFLICT (session_id) DO UPDATE SET last_seen_at = now()`;
const TOUCH_SQL = `UPDATE computer.view_session SET last_seen_at = now() WHERE session_id = $1`;
const CLOSE_SQL = 'DELETE FROM computer.view_session WHERE session_id = $1';
const CLAIM_SQL = `UPDATE computer.view_session
  SET holds_input = ($2::text IS NULL OR session_id::text = $2::text) WHERE agent_id = $1`;
const RELEASE_SQL = 'UPDATE computer.view_session SET holds_input = false WHERE agent_id = $1';
const HOLDS_SQL = 'SELECT holds_input FROM computer.view_session WHERE session_id = $1';
const ADOPT_SQL = `UPDATE computer.view_session s SET holds_input = true
  WHERE s.session_id = $1 AND NOT EXISTS (
    SELECT 1 FROM computer.view_session o
    WHERE o.agent_id = $2 AND o.holds_input AND o.session_id <> $1
      AND o.last_seen_at > now() - make_interval(secs => $3::double precision))`;
const NOTIFY_SQL = 'SELECT pg_notify($1, $2)';
const OPEN_GRANT_SQL = `INSERT INTO computer.control_grant (agent_id, user_id, renew_until)
  VALUES ($1::text, $2::text, now() + interval '${String(CONTROL_GRANT_SECONDS)} seconds')
  ON CONFLICT (agent_id) DO UPDATE SET user_id = EXCLUDED.user_id, renew_until = EXCLUDED.renew_until`;
const RENEW_GRANT_SQL = `UPDATE computer.control_grant
  SET renew_until = now() + interval '${String(CONTROL_GRANT_SECONDS)} seconds'
  WHERE agent_id = $1 AND renew_until >= now() RETURNING 1`;
const END_GRANT_SQL = 'DELETE FROM computer.control_grant WHERE agent_id = $1';

const MS_PER_SECOND = 1000;

const redeem = (pool: pg.Pool, a: Redemption): Promise<boolean> =>
  withUserContext(pool, a.userId, async (c) => {
    await c.query(PRUNE_TICKETS_SQL, [a.nowSeconds - TICKET_PRUNE_GRACE_SECONDS]);
    const r = await c.query(REDEEM_SQL, [a.nonce, a.userId, a.expSeconds, a.nowSeconds]);
    return r.rowCount === 1;
  });

const open = (pool: pg.Pool, liveSeconds: number, a: Opening): Promise<boolean> =>
  withUserContext(pool, a.userId, async (c) => {
    await c.query(LOCK_SQL, [a.agentId]);
    await c.query(PRUNE_SESSIONS_SQL, [a.agentId, liveSeconds * STALE_WINDOWS]);
    const r = await c.query<{ live: number }>(COUNT_SQL, [a.agentId, liveSeconds, a.sessionId]);
    if ((r.rows[0]?.live ?? 0) >= a.max) return false;
    await c.query(OPEN_SQL, [a.sessionId, a.userId, a.agentId]);
    return true;
  });

const changeInput = (
  pool: pg.Pool,
  ids: { userId: string; agentId: string },
  sql: string,
  params: unknown[],
): Promise<void> =>
  withUserContext(pool, ids.userId, async (c) => {
    await c.query(sql, params);
    const note = JSON.stringify({ user_id: ids.userId, agent_id: ids.agentId });
    await c.query(NOTIFY_SQL, [INPUT_CHANNEL, note]);
  });

type InputOps = Pick<LiveViewStore, 'claimInput' | 'releaseInput' | 'holdsInput' | 'adoptInput'>;

function inputOps(pool: pg.Pool, liveSeconds: number): InputOps {
  const run = (userId: string, sql: string, params: unknown[]): Promise<number | null> =>
    withUserContext(pool, userId, async (c) => (await c.query(sql, params)).rowCount);
  return {
    claimInput: (userId, agentId, viewerId) =>
      changeInput(pool, { userId, agentId }, CLAIM_SQL, [agentId, viewerId ?? null]),
    releaseInput: (userId, agentId) =>
      changeInput(pool, { userId, agentId }, RELEASE_SQL, [agentId]),
    holdsInput: (userId, sessionId) =>
      withUserContext(
        pool,
        userId,
        async (c) =>
          (await c.query<{ holds_input: boolean }>(HOLDS_SQL, [sessionId])).rows[0]?.holds_input ===
          true,
      ),
    adoptInput: async (userId, agentId, sessionId) =>
      (await run(userId, ADOPT_SQL, [sessionId, agentId, liveSeconds])) === 1,
  };
}

type GrantOps = Pick<LiveViewStore, 'openGrant' | 'renewGrant' | 'endGrant'>;

function grantOps(pool: pg.Pool): GrantOps {
  const run = (userId: string, sql: string, params: unknown[]): Promise<number | null> =>
    withUserContext(pool, userId, async (c) => (await c.query(sql, params)).rowCount);
  return {
    openGrant: async (userId, agentId) => {
      await run(userId, OPEN_GRANT_SQL, [agentId, userId]);
    },
    renewGrant: async (userId, agentId) => (await run(userId, RENEW_GRANT_SQL, [agentId])) === 1,
    endGrant: async (userId, agentId) => {
      await run(userId, END_GRANT_SQL, [agentId]);
    },
  };
}

export function createPgLiveViewStore(
  pool: pg.Pool,
  options: PgLiveViewStoreOptions = {},
): LiveViewStore {
  const liveSeconds = (options.liveMs ?? VIEW_SESSION_LIVE_MS) / MS_PER_SECOND;
  const run = (userId: string, sql: string, params: unknown[]): Promise<number | null> =>
    withUserContext(pool, userId, async (c) => (await c.query(sql, params)).rowCount);
  return {
    redeemTicket: (userId, nonce, expSeconds, nowSeconds) =>
      redeem(pool, { userId, nonce, expSeconds, nowSeconds }),
    openSession: (userId, agentId, sessionId, max) =>
      open(pool, liveSeconds, { userId, agentId, sessionId, max }),
    touchSession: async (userId, sessionId) => (await run(userId, TOUCH_SQL, [sessionId])) === 1,
    closeSession: async (userId, sessionId) => {
      await run(userId, CLOSE_SQL, [sessionId]);
    },
    ...inputOps(pool, liveSeconds),
    ...grantOps(pool),
  };
}

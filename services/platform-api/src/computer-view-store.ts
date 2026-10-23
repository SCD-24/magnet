import { withUserContext } from '@magnet/db';
import type pg from 'pg';

/** How long a viewer session counts toward the cap after its last heartbeat. */
export const VIEW_SESSION_LIVE_MS = 30_000;
/** How often a connected viewer refreshes its session row. */
export const VIEW_HEARTBEAT_MS = 10_000;
/** A redeemed-ticket row is kept this long past the ticket's expiry, to absorb clock skew. */
export const TICKET_PRUNE_GRACE_SECONDS = 120;
/** Session rows unseen for this many live windows are deleted when a viewer opens. */
const STALE_WINDOWS = 10;

/**
 * The live-view state that every Platform API replica must share: which single-use tickets have
 * been redeemed and which viewers are connected to each desktop (issue #195).
 */
export interface LiveViewStore {
  /**
   * Atomically redeem a ticket.
   * @param userId - ticket owner (tenant).
   * @param nonce - the ticket's nonce.
   * @param expSeconds - the ticket's expiry, epoch seconds.
   * @param nowSeconds - current time, epoch seconds.
   * @returns true for the one caller that redeemed it; false when it was already redeemed or has expired.
   */
  redeemTicket(
    userId: string,
    nonce: string,
    expSeconds: number,
    nowSeconds: number,
  ): Promise<boolean>;
  /**
   * Register a viewer unless the desktop already has `max` live viewers (across all replicas).
   * Idempotent for a session id that is already registered.
   * @returns true when the viewer is registered, false when the cap is reached.
   */
  openSession(userId: string, agentId: string, sessionId: string, max: number): Promise<boolean>;
  /** Refresh a viewer's `last_seen_at`; false when its row is gone. */
  touchSession(userId: string, sessionId: string): Promise<boolean>;
  /** Remove a viewer's row. */
  closeSession(userId: string, sessionId: string): Promise<void>;
  /**
   * Record which viewer took the input lock and tell every replica ({@link INPUT_CHANNEL}).
   * @param viewerId - the viewer (session) that took over; omitted marks every viewer of the
   *   agent as holding it (clients that do not name their tab).
   */
  claimInput(userId: string, agentId: string, viewerId: string | undefined): Promise<void>;
  /** Clear the input holder of an agent's viewers (the lock went back) and tell every replica. */
  releaseInput(userId: string, agentId: string): Promise<void>;
  /** Whether this viewer is the one that took the input lock. */
  holdsInput(userId: string, sessionId: string): Promise<boolean>;
  /**
   * Make a newly opened viewer the input holder when no live viewer of the agent holds it (the
   * holder's stream dropped and reconnected while the user still has the lock).
   * @returns whether the viewer now holds input.
   */
  adoptInput(userId: string, agentId: string, sessionId: string): Promise<boolean>;
  /**
   * Record that the owner explicitly took over the agent's desktop: the grant lives for
   * {@link CONTROL_GRANT_SECONDS} unless the input holder's stream renews it.
   */
  openGrant(userId: string, agentId: string): Promise<void>;
  /**
   * Extend an unexpired grant by {@link CONTROL_GRANT_SECONDS}; a lapsed or ended one stays lapsed.
   * @returns whether a live grant was extended (only then may a control token be minted).
   */
  renewGrant(userId: string, agentId: string): Promise<boolean>;
  /** Delete the agent's grant (hand back). */
  endGrant(userId: string, agentId: string): Promise<void>;
}

/** Lifetime of a take-over grant from its last renewal: the 60 s viewer-gone grace plus one renewal interval. */
export const CONTROL_GRANT_SECONDS = 80;

/** Postgres NOTIFY channel announcing that the input holder of a desktop changed. */
export const INPUT_CHANNEL = 'computer_input';

/** Options of {@link createPgLiveViewStore}. */
export interface PgLiveViewStoreOptions {
  /** Override of {@link VIEW_SESSION_LIVE_MS} (tests). */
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

/** Count the live viewers (other than this one) under a per-desktop lock, then register. */
const open = (pool: pg.Pool, liveSeconds: number, a: Opening): Promise<boolean> =>
  withUserContext(pool, a.userId, async (c) => {
    // Serialises concurrent opens of one desktop across replicas until this tx commits.
    await c.query(LOCK_SQL, [a.agentId]);
    await c.query(PRUNE_SESSIONS_SQL, [a.agentId, liveSeconds * STALE_WINDOWS]);
    const r = await c.query<{ live: number }>(COUNT_SQL, [a.agentId, liveSeconds, a.sessionId]);
    if ((r.rows[0]?.live ?? 0) >= a.max) return false;
    await c.query(OPEN_SQL, [a.sessionId, a.userId, a.agentId]);
    return true;
  });

/** Run an input-holder statement and announce the change in the same transaction. */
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

/** The input-holder operations of the Postgres store. */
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

/** The take-over grant operations of the Postgres store. */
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

/**
 * A {@link LiveViewStore} in Postgres, so replicas of Platform API share it. Every statement runs
 * in a tenant transaction (`app.user_id`), so row-level security applies.
 * @param pool - pool whose role may write `computer.view_*` and `computer.control_grant`
 *   (platform_api_computer).
 * @param options - overrides for tests.
 */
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

import { createHash, randomInt } from 'node:crypto';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { effectivePageSize, newId, notFound, paginate } from './common.js';

/** Crockford base32 alphabet used for link codes. */
export const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** Link code length in characters. */
export const CODE_LENGTH = 8;
/** Link code time-to-live in seconds (10 minutes). */
export const CODE_TTL_SECS = 600;
/** Maximum open codes per external sender. */
export const MAX_OPEN_CODES = 5;

const IDENTITY_COLS = 'id, kind, external_user_id, display, address, is_default_notify, created_at';

/** A channel_identity row. */
export interface IdentityRow {
  id: string;
  kind: string;
  external_user_id: string;
  display: string;
  address: string;
  is_default_notify: boolean;
  created_at: Date;
}

/** Map an identity row to the proto ChannelIdentity shape. */
export function toIdentity(row: IdentityRow) {
  return {
    id: row.id,
    kind: row.kind,
    externalUserId: row.external_user_id,
    display: row.display,
    address: row.address,
    isDefaultNotify: row.is_default_notify,
    createdAt: timestampFromDate(row.created_at),
  };
}

/**
 * Generate a random link code.
 * @returns CODE_LENGTH Crockford base32 characters.
 */
export function generateLinkCode(): string {
  return Array.from(
    { length: CODE_LENGTH },
    () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)],
  ).join('');
}

/**
 * SHA-256 hex of the uppercased code (what is stored).
 * @param code - user-visible code.
 * @returns hex digest.
 */
export function hashLinkCode(code: string): string {
  return createHash('sha256').update(code.toUpperCase()).digest('hex');
}

/** Fields describing a sender to link. */
export interface CodeInput {
  kind: string;
  externalUserId: string;
  display: string;
  address: string;
}

/**
 * Create a link code for an external sender.
 * @param pool - pg pool.
 * @param input - sender fields.
 * @returns the plaintext code and its expiry.
 * @throws ConnectError ResourceExhausted when too many codes are open.
 */
export async function createCode(pool: pg.Pool, input: CodeInput) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `${input.kind}:${input.externalUserId}`,
    ]);
    const out = await insertCode(c, input);
    await c.query('COMMIT');
    return out;
  } catch (error) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    c.release();
  }
}

/**
 * Reject when the sender already has too many open codes.
 * @param pool - pg client.
 * @param input - sender fields.
 * @throws ConnectError ResourceExhausted when the quota is reached.
 */
async function assertCodeQuota(pool: pg.PoolClient, input: CodeInput): Promise<void> {
  const open = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM registry.channel_link_code
     WHERE kind = $1 AND external_user_id = $2 AND consumed_at IS NULL AND expires_at > now()`,
    [input.kind, input.externalUserId],
  );
  if ((open.rows[0]?.n ?? 0) >= MAX_OPEN_CODES) {
    throw new ConnectError('too_many_codes', Code.ResourceExhausted);
  }
}

async function insertCode(pool: pg.PoolClient, input: CodeInput) {
  await assertCodeQuota(pool, input);
  const code = generateLinkCode();
  const res = await pool.query<{ expires_at: Date }>(
    `INSERT INTO registry.channel_link_code
       (code_hash, kind, external_user_id, display, address, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6)) RETURNING expires_at`,
    [
      hashLinkCode(code),
      input.kind,
      input.externalUserId,
      input.display,
      input.address,
      CODE_TTL_SECS,
    ],
  );
  const expires = res.rows[0]?.expires_at;
  if (expires === undefined) throw new ConnectError('insert failed', Code.Internal);
  return { code, expiresAt: timestampFromDate(expires) };
}

/**
 * Preview an open link code.
 * @param pool - pg pool.
 * @param code - user-visible code.
 * @returns the sender description.
 * @throws ConnectError NotFound or FailedPrecondition code_expired.
 */
export async function previewCode(pool: pg.Pool, code: string) {
  const res = await pool.query<CodeInput & { dead: boolean }>(
    `SELECT kind, external_user_id AS "externalUserId", display, address,
            (consumed_at IS NOT NULL OR expires_at <= now()) AS dead
     FROM registry.channel_link_code WHERE code_hash = $1`,
    [hashLinkCode(code)],
  );
  const row = res.rows[0];
  if (row === undefined) throw notFound('code');
  if (row.dead) throw new ConnectError('code_expired', Code.FailedPrecondition);
  return { kind: row.kind, display: row.display, address: row.address };
}

interface ConsumedRow {
  kind: string;
  external_user_id: string;
  display: string;
  address: string;
}

async function consumeCode(c: pg.PoolClient, code: string): Promise<ConsumedRow> {
  const hash = hashLinkCode(code);
  const res = await c.query<ConsumedRow>(
    `UPDATE registry.channel_link_code SET consumed_at = now()
     WHERE code_hash = $1 AND consumed_at IS NULL AND expires_at > now()
     RETURNING kind, external_user_id, display, address`,
    [hash],
  );
  const row = res.rows[0];
  if (row !== undefined) return row;
  const known = await c.query('SELECT 1 FROM registry.channel_link_code WHERE code_hash = $1', [
    hash,
  ]);
  if (known.rowCount === 0) throw notFound('code');
  throw new ConnectError('code_expired', Code.FailedPrecondition);
}

const UNIQUE_VIOLATION = '23505';

/**
 * Lock the user's default-notify slot and report whether they have no identities yet.
 * @param c - pg client.
 * @param userId - owner.
 * @returns true when the user has no identity.
 */
async function isFirstIdentity(c: pg.PoolClient, userId: string): Promise<boolean> {
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`channel_default:${userId}`]);
  const existing = await c.query(
    'SELECT 1 FROM registry.channel_identity WHERE user_id = $1 LIMIT 1',
    [userId],
  );
  return existing.rowCount === 0;
}

/** Insert the identity; returns undefined when (kind, external_user_id) is already taken. */
async function insertIdentity(c: pg.PoolClient, userId: string, link: ConsumedRow) {
  const first = await isFirstIdentity(c, userId);
  await c.query('SAVEPOINT ins');
  try {
    const res = await c.query<IdentityRow>(
      `INSERT INTO registry.channel_identity
         (id, user_id, kind, external_user_id, display, address, is_default_notify)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${IDENTITY_COLS}`,
      [newId(), userId, link.kind, link.external_user_id, link.display, link.address, first],
    );
    return res.rows[0] as IdentityRow;
  } catch (error) {
    if ((error as { code?: string }).code !== UNIQUE_VIOLATION) throw error;
    await c.query('ROLLBACK TO SAVEPOINT ins');
    return undefined;
  }
}

async function existingIdentity(c: pg.PoolClient, link: ConsumedRow) {
  const res = await c.query<{ identity_id: string; user_id: string }>(
    'SELECT identity_id, user_id FROM registry.resolve_channel_identity($1, $2)',
    [link.kind, link.external_user_id],
  );
  return res.rows[0];
}

async function ownIdentity(c: pg.PoolClient, identityId: string) {
  const res = await c.query<IdentityRow>(
    `SELECT ${IDENTITY_COLS} FROM registry.channel_identity WHERE id = $1`,
    [identityId],
  );
  return toIdentity(res.rows[0] as IdentityRow);
}

/**
 * Confirm a link code for a user, creating the identity.
 * @param pool - pg pool.
 * @param userId - confirming user.
 * @param code - user-visible code.
 * @returns the (new or existing own) identity.
 * @throws ConnectError AlreadyExists already_linked when another user owns it.
 */
export async function confirmCode(pool: pg.Pool, userId: string, code: string) {
  // The code stays consumed even when linking fails: decide in the tx, commit, throw after.
  const outcome = await withUserContext(pool, userId, async (c) => {
    const link = await consumeCode(c, code);
    const found = await existingIdentity(c, link);
    if (found === undefined) {
      const row = await insertIdentity(c, userId, link);
      if (row !== undefined) return toIdentity(row);
      // Lost an insert race: the winner may be this same user (concurrent confirm).
      const raced = await existingIdentity(c, link);
      return raced?.user_id === userId ? ownIdentity(c, raced.identity_id) : undefined;
    }
    if (found.user_id !== userId) return undefined;
    return ownIdentity(c, found.identity_id);
  });
  if (outcome === undefined) throw new ConnectError('already_linked', Code.AlreadyExists);
  return outcome;
}

/**
 * Resolve an external sender to a user, identity and thread.
 * @param pool - pg pool.
 * @param req - sender and conversation.
 * @param req.kind - channel kind.
 * @param req.externalUserId - sender id.
 * @param req.conversationKey - conversation key.
 * @returns linked=false when unknown.
 */
export async function resolveSender(
  pool: pg.Pool,
  req: { kind: string; externalUserId: string; conversationKey: string },
) {
  const res = await pool.query<{ identity_id: string; user_id: string }>(
    'SELECT identity_id, user_id FROM registry.resolve_channel_identity($1, $2)',
    [req.kind, req.externalUserId],
  );
  const row = res.rows[0];
  if (row === undefined) return { linked: false, userId: '', identityId: '', threadId: '' };
  const threadId = await withUserContext(pool, row.user_id, async (c) => {
    await c.query(
      `INSERT INTO registry.channel_thread (kind, conversation_key, user_id, thread_id)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [req.kind, req.conversationKey, row.user_id, newId()],
    );
    const t = await c.query<{ thread_id: string }>(
      `SELECT thread_id FROM registry.channel_thread
       WHERE kind = $1 AND conversation_key = $2 AND user_id = $3`,
      [req.kind, req.conversationKey, row.user_id],
    );
    return t.rows[0]?.thread_id ?? '';
  });
  return { linked: true, userId: row.user_id, identityId: row.identity_id, threadId };
}

/**
 * List a user's identities, paginated by id.
 * @param c - user-scoped client.
 * @param userId - owner.
 * @param pageSize - requested size (0 = default).
 * @param pageToken - last id of the previous page.
 * @returns the page and next token.
 */
export async function listIdentities(
  c: pg.PoolClient,
  userId: string,
  pageSize: number,
  pageToken: string,
) {
  const size = effectivePageSize(pageSize);
  const res = await c.query<IdentityRow>(
    `SELECT ${IDENTITY_COLS} FROM registry.channel_identity
     WHERE user_id = $1 AND id > $2 ORDER BY id LIMIT $3`,
    [userId, pageToken, size + 1],
  );
  const { page, next } = paginate(res.rows, size);
  return { identities: page.map(toIdentity), nextPageToken: next };
}

/**
 * Delete a user's identity, promoting the oldest remaining one if it was the default.
 * @param c - user-scoped client.
 * @param userId - owner.
 * @param identityId - identity to remove.
 * @throws ConnectError NotFound when not the user's.
 */
export async function unlinkIdentity(c: pg.PoolClient, userId: string, identityId: string) {
  const del = await c.query<{ is_default_notify: boolean }>(
    'DELETE FROM registry.channel_identity WHERE id = $1 AND user_id = $2 RETURNING is_default_notify',
    [identityId, userId],
  );
  if (del.rows[0] === undefined) throw notFound('identity');
  if (!del.rows[0].is_default_notify) return;
  await c.query(
    `UPDATE registry.channel_identity SET is_default_notify = true WHERE id = (
       SELECT id FROM registry.channel_identity WHERE user_id = $1 ORDER BY created_at, id LIMIT 1)`,
    [userId],
  );
}

/**
 * Make an identity the user's default notification destination.
 * @param c - user-scoped client.
 * @param userId - owner.
 * @param identityId - identity to promote.
 * @throws ConnectError NotFound when not the user's.
 */
export async function setDefaultIdentity(c: pg.PoolClient, userId: string, identityId: string) {
  await c.query(
    'UPDATE registry.channel_identity SET is_default_notify = false WHERE user_id = $1 AND is_default_notify',
    [userId],
  );
  const res = await c.query(
    'UPDATE registry.channel_identity SET is_default_notify = true WHERE id = $1 AND user_id = $2',
    [identityId, userId],
  );
  if (res.rowCount === 0) throw notFound('identity');
}

/**
 * Whether the user has an identity for the destination.
 * @param c - user-scoped client.
 * @param userId - owner.
 * @param kind - channel kind.
 * @param externalUserId - external id.
 * @returns true when linked.
 */
export async function destinationAllowed(
  c: pg.PoolClient,
  userId: string,
  kind: string,
  externalUserId: string,
): Promise<boolean> {
  const res = await c.query(
    'SELECT 1 FROM registry.channel_identity WHERE user_id = $1 AND kind = $2 AND external_user_id = $3',
    [userId, kind, externalUserId],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * The user's default notification identity, if any.
 * @param c - user-scoped client.
 * @param userId - owner.
 * @returns the identity or undefined.
 */
export async function defaultIdentity(c: pg.PoolClient, userId: string) {
  const res = await c.query<IdentityRow>(
    `SELECT ${IDENTITY_COLS} FROM registry.channel_identity
     WHERE user_id = $1 AND is_default_notify`,
    [userId],
  );
  return res.rows[0] === undefined ? undefined : toIdentity(res.rows[0]);
}

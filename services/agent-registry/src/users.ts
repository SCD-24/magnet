import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { UserDirectory } from '@magnet/guard-proto';
import type pg from 'pg';
import { ulid } from 'ulid';

const FALLBACK_USERNAME = 'user';

interface EnsureRow {
  id: string;
  username: string;
  default_agent_id: string | null;
  created: boolean;
}

/**
 * Sanitise a preferred username to [a-z0-9-]; falls back to 'user' when empty.
 * @param raw - preferred_username claim.
 * @returns a non-empty lowercase username.
 */
export function sanitizeUsername(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]/g, '');
  return cleaned === '' ? FALLBACK_USERNAME : cleaned;
}

function requireIdentity(req: { issuer: string; subject: string }): void {
  if (req.issuer === '' || req.subject === '') {
    throw new ConnectError('issuer and subject are required', Code.InvalidArgument);
  }
}

async function ensureUser(
  pool: pg.Pool,
  req: { issuer: string; subject: string; preferredUsername: string },
): Promise<{ userId: string; username: string; defaultAgentId: string; created: boolean }> {
  requireIdentity(req);
  const res = await pool.query<EnsureRow>(
    'SELECT id, username, default_agent_id, created FROM registry.ensure_user($1, $2, $3, $4)',
    [ulid(), req.issuer, req.subject, sanitizeUsername(req.preferredUsername)],
  );
  const row = res.rows[0];
  if (row === undefined) throw new ConnectError('ensure_user returned no row', Code.Internal);
  return {
    userId: row.id,
    username: row.username,
    defaultAgentId: row.default_agent_id ?? '',
    created: row.created,
  };
}

/**
 * Register the UserDirectory service on a Connect router.
 * @param router - router to register on.
 * @param pool - pg pool backing the handlers.
 */
export function registerUsers(router: ConnectRouter, pool: pg.Pool): void {
  router.service(UserDirectory, {
    ensureUser: (req) => ensureUser(pool, req),
    async resolveUser(req) {
      requireIdentity(req);
      const res = await pool.query<{ user_id: string | null }>(
        'SELECT registry.resolve_user($1, $2) AS user_id',
        [req.issuer, req.subject],
      );
      const id = res.rows[0]?.user_id ?? null;
      if (id === null) throw new ConnectError('user not found', Code.NotFound);
      return { userId: id };
    },
  });
}

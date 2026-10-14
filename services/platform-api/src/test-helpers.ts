import type { Client } from '@connectrpc/connect';
import { createPool } from '@magnet/db';
import type { Agents, UserDirectory } from '@magnet/guard-proto';
import { AuthError } from '@magnet/service-kit';
import { withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import type { Verifier } from './routes.js';

/** Test verifier: token `good-<name>` yields subject `<name>`; anything else is rejected. */
export const stubVerifier: Verifier = {
  verify(input) {
    const token = (input ?? '').replace(/^Bearer\s+/i, '');
    if (!token.startsWith('good-')) return Promise.reject(new AuthError('invalid', 'bad'));
    return Promise.resolve({
      issuer: 'https://issuer',
      subject: token.slice('good-'.length),
      preferredUsername: 'name',
    });
  },
};

/** Test user directory mapping subject -> fixed user id (default agent id given). */
export function stubDirectory(
  ids: Record<string, string>,
  defaultAgentId = '',
): Client<typeof UserDirectory> {
  const ensureUser = (req: { subject: string }): Promise<unknown> =>
    Promise.resolve({ userId: ids[req.subject], username: `u-${req.subject}`, defaultAgentId });
  return { ensureUser } as unknown as Client<typeof UserDirectory>;
}

/** Test agents client around a listAgents function. */
export function stubAgents(listAgents: (req: unknown) => unknown): Client<typeof Agents> {
  return { listAgents: (r: unknown) => Promise.resolve(listAgents(r)) } as unknown as Client<
    typeof Agents
  >;
}

/** Insert a message.received event for a user (append-only log; never cleaned up). */
export async function insertMessage(
  pool: ReturnType<typeof createPool>,
  userId: string,
  threadId: string,
): Promise<string> {
  const id = ulid();
  await withUserContext(pool, userId, (c) =>
    c.query(
      `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
       VALUES ($1, 'message.received', $2, now(), $3, 'web-app', 'user')`,
      [id, JSON.stringify({ threadId }), userId],
    ),
  );
  return id;
}

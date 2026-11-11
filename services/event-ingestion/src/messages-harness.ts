import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Code, ConnectError } from '@connectrpc/connect';
import { AuthError, createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { createMessagesHandler } from './messages.js';
import type { MessagesDeps } from './messages.js';

export const ORIGIN = 'http://web.test';
export const OK_TOKEN = 'Bearer good';
export const NEW_TOKEN = 'Bearer new';
export const PENDING_TOKEN = 'Bearer pending';
export const REJECTED_TOKEN = 'Bearer rejected';
export const WEIRD_TOKEN = 'Bearer weird';
export const BLANK_TOKEN = 'Bearer blank';
export const userId = ulid();
export const threadId = ulid();

/** Number of verifier calls so far; tests reset `n`. */
export const verifyCalls = { n: 0 };
export const verifier = {
  verify: async (h: string | undefined) => {
    verifyCalls.n += 1;
    const subjects: Record<string, string> = {
      [OK_TOKEN]: 'sub',
      [NEW_TOKEN]: 'new',
      [PENDING_TOKEN]: 'pending',
      [REJECTED_TOKEN]: 'rejected',
      [WEIRD_TOKEN]: 'weird',
      [BLANK_TOKEN]: 'blank',
    };
    const subject = h === undefined ? undefined : subjects[h];
    if (subject === undefined) throw new AuthError('invalid', 'bad');
    return { issuer: 'iss', subject, preferredUsername: 'u', emailVerified: false };
  },
};
export const users = {
  resolveUser: async (req: { issuer: string; subject: string }) => {
    if (req.subject === 'new') throw new ConnectError('nf', Code.NotFound);
    if (req.subject === 'pending') return { userId, status: 'pending' };
    if (req.subject === 'rejected') return { userId, status: 'rejected' };
    if (req.subject === 'weird') return { userId, status: 'bogus' };
    if (req.subject === 'blank') return { userId } as { userId: string; status: string };
    return { userId, status: 'approved' };
  },
};

export function listen(pool: pg.Pool): Promise<Server> {
  const deps: MessagesDeps = {
    verifier,
    users,
    pool,
    webOrigin: ORIGIN,
    logger: createLogger('test', 'silent'),
  };
  const server = createServer(createMessagesHandler(deps));
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

export function post(server: Server, body: unknown, auth: string | undefined = OK_TOKEN) {
  const { port } = server.address() as AddressInfo;
  return fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

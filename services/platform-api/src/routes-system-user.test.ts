import { createLogger, startHttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const USER_A = ulid();
const ORIGIN = 'https://app.example';

describe('Q4: system user id from the directory', () => {
  it('is rejected 401 before any handler; a normal id still passes', async () => {
    const list = vi.fn(() => ({ agents: [], nextPageToken: '' }));
    const srv = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ sys: '0'.repeat(26), a: USER_A }, ''),
        agents: stubAgents(list),
        pool: {} as pg.Pool,
        webOrigin: ORIGIN,
      }),
    });
    const hit = (path: string, user: string): Promise<Response> =>
      fetch(`http://127.0.0.1:${srv.port}${path}`, {
        headers: { authorization: `Bearer good-${user}` },
      });
    try {
      expect((await hit('/v1/me', 'sys')).status).toBe(401);
      expect((await hit('/v1/agents', 'sys')).status).toBe(401);
      expect(list).not.toHaveBeenCalled();
      expect((await hit('/v1/me', 'a')).status).toBe(200);
      expect((await hit('/v1/agents', 'a')).status).toBe(200);
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      await srv.close();
    }
  });
});

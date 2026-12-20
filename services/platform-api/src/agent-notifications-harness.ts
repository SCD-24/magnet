import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { ChannelLinks } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, vi } from 'vitest';
import type { Mock } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

export const USER = '01J00000000000000000000USR';
export const AGENT = '01J0000000000000000000AGNT';
export const getAgentNotificationPrefs: Mock = vi.fn();
export const setAgentNotificationPrefs: Mock = vi.fn();
const channels = {
  getAgentNotificationPrefs,
  setAgentNotificationPrefs,
} as unknown as Client<typeof ChannelLinks>;
let server: HttpServer;
const env = { base: '' };

export function start(withChannels: boolean): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER }, USER),
      agents: stubAgents(() => ({})),
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
      channels: withChannels ? channels : undefined,
    }),
  });
}

export const call = (
  method: string,
  path: string,
  raw?: string,
  origin = env.base,
): Promise<Response> =>
  fetch(`${origin}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(raw === undefined ? {} : { body: raw }),
  });
export const notificationsPath = (id = AGENT): string => `/v1/agents/${id}/notifications`;
export const putJson = (b: unknown, id = AGENT): Promise<Response> =>
  call('PUT', notificationsPath(id), JSON.stringify(b));
export const reject = (code: Code, msg = 'x'): Promise<never> =>
  Promise.reject(new ConnectError(msg, code));
export const result = async (res: Response): Promise<[number, unknown]> => [
  res.status,
  await res.json(),
];

export function installHarness(): void {
  beforeAll(async () => {
    server = await start(true);
    env.base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.close());
  beforeEach(() => {
    getAgentNotificationPrefs.mockReset();
    setAgentNotificationPrefs.mockReset();
  });
}

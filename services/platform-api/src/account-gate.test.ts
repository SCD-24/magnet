import type { Client } from '@connectrpc/connect';
import type { Agents, UserDirectory } from '@magnet/guard-proto';
import { createLogger, isAdminEmail, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccountGateError, assertAccountApproved } from './account-gate.js';
import { createComputerStream } from './computer-stream.js';
import { createRoutes } from './routes.js';
import type { Stream } from './stream.js';
import { stubAgents, stubVerifier } from './test-helpers.js';
import { memoryViewStore } from './view-store-harness.js';

let status = 'approved';
const listAgents = vi.fn(() => ({ agents: [], nextPageToken: '' }));
const directory = {
  ensureUser: () => Promise.resolve({ userId: 'u1', username: 'n', defaultAgentId: '', status }),
} as unknown as Client<typeof UserDirectory>;
let server: HttpServer;
let hub: Stream;
let hubServer: HttpServer;

beforeAll(async () => {
  const logger = createLogger('test', 'silent');
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger,
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: directory,
      agents: stubAgents(listAgents),
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
    }),
  });
  hub = createComputerStream({
    verifier: stubVerifier,
    userDirectory: directory,
    agents: {} as Client<typeof Agents>,
    computer: {} as never,
    store: memoryViewStore(),
    ticketSecret: 'secret',
    logger,
  });
  hubServer = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger,
    handler: (_req, res) => res.end(),
    onUpgrade: (...args) => hub.onUpgrade(...args),
  });
});

afterAll(async () => {
  await hub.close();
  await hubServer.close();
  await server.close();
});

const getAgents = (): Promise<Response> =>
  fetch(`http://127.0.0.1:${server.port}/v1/agents`, {
    headers: { authorization: 'Bearer good-a' },
  });

describe('account gate', () => {
  it('passes only exactly approved; unknown or empty is pending', () => {
    expect(() => assertAccountApproved('approved')).not.toThrow();
    expect(() => assertAccountApproved('pending')).toThrow(AccountGateError);
    expect(() => assertAccountApproved('rejected')).toThrow(AccountGateError);
    for (const s of ['', 'Approved', 'bogus']) {
      expect(() => assertAccountApproved(s)).toThrow('account pending');
    }
  });

  it('an env-listed verified admin passes whatever the stored status is', () => {
    const original = process.env.MAGNET_ADMIN_EMAILS;
    process.env.MAGNET_ADMIN_EMAILS = 'Boss@X.io';
    try {
      const admin = isAdminEmail('boss@x.io', true);
      for (const s of ['pending', 'rejected', '', 'bogus']) {
        expect(() => assertAccountApproved(s, admin)).not.toThrow();
        expect(() => assertAccountApproved(s, isAdminEmail('boss@x.io', false))).toThrow(
          AccountGateError,
        );
      }
    } finally {
      if (original === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
      else process.env.MAGNET_ADMIN_EMAILS = original;
    }
  });

  it.each([
    ['pending', 'account_pending'],
    ['rejected', 'account_rejected'],
    ['bogus', 'account_pending'],
  ])('REST answers 403 for a %s account', async (s, code) => {
    status = s;
    listAgents.mockClear();
    const res = await getAgents();
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(code);
    expect(listAgents).not.toHaveBeenCalled();
  });

  it('REST serves an approved account', async () => {
    status = 'approved';
    expect((await getAgents()).status).toBe(200);
    expect(listAgents).toHaveBeenCalled();
  });

  it.each([
    ['pending', 'account_pending'],
    ['rejected', 'account_rejected'],
    ['bogus', 'account_pending'],
  ])('computer stream refuses a %s account with 403', async (s, code) => {
    status = s;
    const ws = new WebSocket(
      `ws://127.0.0.1:${hubServer.port}/v1/computer/stream?ticket=x&agent=y`,
      ['binary', 'bearer.good-a'],
    );
    const body = await new Promise<{ code: number; text: string }>((resolve) => {
      ws.once('unexpected-response', (_req, res) => {
        let text = '';
        res.on('data', (d: Buffer) => (text += d.toString()));
        res.on('end', () => resolve({ code: res.statusCode ?? 0, text }));
      });
      ws.once('error', () => undefined);
    });
    expect(body.code).toBe(403);
    expect(body.text).toContain(code);
  });
});

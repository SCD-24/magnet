import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { PolicyGuard } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer, Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const USER_A = ulid();
const USER_B = ulid();
const AGENT = ulid();
const listAgentApprovals = vi.fn();
const guard = { listAgentApprovals } as unknown as Client<typeof PolicyGuard>;
const warn = vi.fn();
const logger = { warn } as unknown as Logger;
let server: HttpServer;
let bare: HttpServer;

const serve = (withGuard: boolean): Promise<HttpServer> =>
  startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A, b: USER_B }),
      agents: stubAgents(() => ({})),
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
      guard: withGuard ? guard : undefined,
      logger,
    }),
  });

const path = (q = ''): string => `/v1/agents/${AGENT}/approvals${q}`;
const get = (p: string, user = 'a', s: HttpServer = server): Promise<Response> =>
  fetch(`http://127.0.0.1:${s.port}${p}`, { headers: { authorization: `Bearer good-${user}` } });
const fail = (code: Code): Promise<never> => Promise.reject(new ConnectError('x', code));

const row = {
  id: 'ap1',
  taskId: 't1',
  agentId: AGENT,
  toolRef: 'mail@1:send',
  destination: 'https://api.example.com/send',
  argumentsJson: '{"to":"a@b.c"}',
  riskClass: 'write_reversible',
  actionHash: 'abcd',
  status: 'approved',
  expiresAt: { seconds: 1_700_000_000n, nanos: 500_000_000 },
  decidedAt: { seconds: 1_700_000_100n, nanos: 0 },
  convertible: true,
  notConvertibleReason: '',
};

beforeAll(async () => {
  server = await serve(true);
  bare = await serve(false);
});

afterAll(async () => {
  await server.close();
  await bare.close();
});

beforeEach(() => {
  listAgentApprovals.mockReset();
  warn.mockReset();
});

describe('GET /v1/agents/:id/approvals', () => {
  it('forwards the bearer token, defaulting page size and status', async () => {
    listAgentApprovals.mockResolvedValue({ approvals: [], nextPageToken: '' });
    const res = await get(path());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ approvals: [], nextPageToken: null });
    expect(listAgentApprovals).toHaveBeenCalledWith({
      agentId: AGENT,
      status: '',
      pageToken: '',
      pageSize: 50,
      userOidcToken: 'good-a',
    });
  });

  it('forwards status, pageToken and limit and maps rows', async () => {
    const token = ulid();
    listAgentApprovals.mockResolvedValue({
      approvals: [row, { ...row, id: 'ap2', argumentsJson: '', decidedAt: undefined }],
      nextPageToken: 'ap2',
    });
    const res = await get(path(`?status=approved&pageToken=${token}&limit=2`));
    expect(listAgentApprovals).toHaveBeenCalledWith({
      agentId: AGENT,
      status: 'approved',
      pageToken: token,
      pageSize: 2,
      userOidcToken: 'good-a',
    });
    const body = (await res.json()) as {
      approvals: Record<string, unknown>[];
      nextPageToken: string;
    };
    expect(body.nextPageToken).toBe('ap2');
    expect(body.approvals[0]).toEqual({
      id: 'ap1',
      taskId: 't1',
      agentId: AGENT,
      action: {
        toolRef: 'mail@1:send',
        destination: 'https://api.example.com/send',
        arguments: { to: 'a@b.c' },
      },
      riskClass: 'write_reversible',
      actionHash: 'abcd',
      status: 'approved',
      expiresAt: '2023-11-14T22:13:20.500Z',
      decidedAt: '2023-11-14T22:15:00.000Z',
      convertible: true,
      notConvertibleReason: '',
    });
    expect(body.approvals[1]).toMatchObject({ decidedAt: null, action: { arguments: null } });
    expect(body.approvals[0]).not.toHaveProperty('threadId');
  });

  it('passes a not-convertible reason through unchanged', async () => {
    listAgentApprovals.mockResolvedValue({
      approvals: [{ ...row, convertible: false, notConvertibleReason: 'not_convertible' }],
      nextPageToken: '',
    });
    const res = await get(path());
    const body = (await res.json()) as { approvals: Record<string, unknown>[] };
    expect(body.approvals[0]).toMatchObject({
      convertible: false,
      notConvertibleReason: 'not_convertible',
    });
  });

  it('clamps limit to 200', async () => {
    listAgentApprovals.mockResolvedValue({ approvals: [], nextPageToken: '' });
    await get(path('?limit=999'));
    expect(listAgentApprovals).toHaveBeenCalledWith(expect.objectContaining({ pageSize: 200 }));
  });

  it.each([
    ['/v1/agents/nope/approvals', 'invalid_agent_id'],
    [path('?status=bogus'), 'invalid_status'],
    [path('?pageToken=nope'), 'invalid_page_token'],
    [path('?limit=0'), 'invalid_limit'],
    [path('?limit=abc'), 'invalid_limit'],
  ])('rejects %s', async (p, code) => {
    const res = await get(p);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code, message: expect.any(String) });
    expect(listAgentApprovals).not.toHaveBeenCalled();
  });

  it('requires a valid bearer token', async () => {
    expect((await fetch(`http://127.0.0.1:${server.port}${path()}`)).status).toBe(401);
    const bad = await fetch(`http://127.0.0.1:${server.port}${path()}`, {
      headers: { authorization: 'Bearer nope' },
    });
    expect(bad.status).toBe(401);
    expect(listAgentApprovals).not.toHaveBeenCalled();
  });

  it.each([
    [Code.NotFound, 404, 'not_found'],
    [Code.PermissionDenied, 403, 'forbidden'],
    [Code.Unauthenticated, 401, 'unauthorized'],
    [Code.Unavailable, 502, 'guard_unavailable'],
  ])('maps guard code %s to %i', async (code, status, error) => {
    listAgentApprovals.mockImplementation(() => fail(code));
    const res = await get(path());
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ code: error, message: expect.any(String) });
  });

  it('logs one warn for a guard failure, with op, code, reason and agent, never the token', async () => {
    listAgentApprovals.mockImplementation(() =>
      Promise.reject(new ConnectError('idp_unavailable', Code.Unavailable)),
    );
    const res = await get(path());
    expect(res.status).toBe(502);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      {
        event: 'guard.approval_call_failed',
        op: 'list_agent',
        code: 'Unavailable',
        reason: 'idp_unavailable',
        agentId: AGENT,
      },
      'guard call failed',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('good-a');
  });

  it('logs non_connect for a plain guard error, with no reason', async () => {
    listAgentApprovals.mockRejectedValue(new Error('boom'));
    await get(path());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      {
        event: 'guard.approval_call_failed',
        op: 'list_agent',
        code: 'non_connect',
        agentId: AGENT,
      },
      'guard call failed',
    );
  });

  it('logs nothing on a successful list', async () => {
    listAgentApprovals.mockResolvedValue({ approvals: [], nextPageToken: '' });
    expect((await get(path())).status).toBe(200);
    expect(warn).not.toHaveBeenCalled();
  });

  it("scopes by the caller's own token, never by the URL", async () => {
    listAgentApprovals.mockResolvedValue({ approvals: [], nextPageToken: '' });
    await get(path(`?userId=${USER_A}`), 'b');
    expect(listAgentApprovals).toHaveBeenCalledWith(
      expect.objectContaining({ userOidcToken: 'good-b' }),
    );
    expect(listAgentApprovals.mock.calls[0]?.[0]).not.toHaveProperty('userId');
  });

  it('answers 502 when no guard is configured', async () => {
    const res = await get(path(), 'a', bare);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: 'guard_unavailable', message: expect.any(String) });
  });
});

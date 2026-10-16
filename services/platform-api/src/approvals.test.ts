import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createPool, withUserContext } from '@magnet/db';
import type { PolicyGuard } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const USER_A = ulid();
const USER_B = ulid();
const hasDb = Boolean(process.env.DATABASE_URL);
const pool = hasDb ? createPool(process.env.DATABASE_URL ?? '') : ({} as pg.Pool);
const decideApproval = vi.fn();
const convertApprovalToRule = vi.fn();
const guard = { decideApproval, convertApprovalToRule } as unknown as Client<typeof PolicyGuard>;
let server: HttpServer;
let base: string;

const post = (id: string, body: unknown, raw?: string): Promise<Response> =>
  fetch(`${base}/v1/approvals/${id}/decision`, {
    method: 'POST',
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    body: raw ?? JSON.stringify(body),
  });
const get = (path: string, user = 'a'): Promise<Response> =>
  fetch(`${base}${path}`, { headers: { authorization: `Bearer good-${user}` } });
const ok = { approve: true, actionHash: 'abc' };
const fail = (code: Code, msg = 'x'): Promise<never> => Promise.reject(new ConnectError(msg, code));

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A, b: USER_B }),
      agents: stubAgents(() => ({})),
      pool,
      webOrigin: 'https://app.example',
      guard,
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server.close();
  if (hasDb) await pool.end();
});

beforeEach(() => {
  decideApproval.mockReset();
  convertApprovalToRule.mockReset();
});

describe('POST /v1/approvals/:id/decision', () => {
  it('approves, forwarding the bearer token unchanged', async () => {
    decideApproval.mockResolvedValue({ approved: true });
    const res = await post('ap1', ok);
    expect(await res.json()).toEqual({ approved: true, ruleId: null });
    expect(decideApproval).toHaveBeenCalledWith({
      approvalId: 'ap1',
      approve: true,
      actionHash: 'abc',
      userOidcToken: 'good-a',
    });
    expect(convertApprovalToRule).not.toHaveBeenCalled();
  });

  it('denies', async () => {
    decideApproval.mockResolvedValue({ approved: false });
    const res = await post('ap1', { approve: false, actionHash: 'abc', alwaysAllow: true });
    expect(await res.json()).toEqual({ approved: false, ruleId: null });
    expect(convertApprovalToRule).not.toHaveBeenCalled();
  });

  it('converts to a rule on alwaysAllow', async () => {
    decideApproval.mockResolvedValue({ approved: true });
    convertApprovalToRule.mockResolvedValue({ ruleId: 'r1' });
    const res = await post('ap1', { ...ok, alwaysAllow: true });
    expect(await res.json()).toEqual({ approved: true, ruleId: 'r1' });
    expect(convertApprovalToRule).toHaveBeenCalledWith({
      approvalId: 'ap1',
      userOidcToken: 'good-a',
    });
  });

  it('reports ruleError when conversion fails but approval succeeded', async () => {
    decideApproval.mockResolvedValue({ approved: true });
    convertApprovalToRule.mockImplementation(() =>
      fail(Code.FailedPrecondition, 'not_convertible'),
    );
    const res = await post('ap1', { ...ok, alwaysAllow: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      approved: true,
      ruleId: null,
      ruleError: 'not_convertible',
    });
  });

  it.each([
    [Code.Unauthenticated, 'x', 401, 'unauthorized'],
    [Code.PermissionDenied, 'x', 403, 'forbidden'],
    [Code.NotFound, 'x', 404, 'not_found'],
    [Code.InvalidArgument, 'x', 400, 'invalid_request'],
    [Code.FailedPrecondition, 'step_up_required', 403, 'step_up_required'],
    [Code.FailedPrecondition, 'approval_expired', 409, 'approval_expired'],
    [Code.FailedPrecondition, 'already_decided', 409, 'already_decided'],
    [Code.FailedPrecondition, 'action_hash_mismatch', 409, 'action_hash_mismatch'],
    [Code.FailedPrecondition, 'other', 502, 'guard_unavailable'],
    [Code.Unavailable, 'x', 502, 'guard_unavailable'],
  ])('maps guard code %s (%s) to %i', async (code, msg, status, error) => {
    decideApproval.mockImplementation(() => fail(code, msg));
    const res = await post('ap1', ok);
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ code: error, message: expect.any(String) });
  });

  it('validates the body and its size', async () => {
    expect((await post('ap1', { approve: 'yes', actionHash: 'a' })).status).toBe(400);
    expect((await post('ap1', {}, '{not json')).status).toBe(400);
    const big = { ...ok, actionHash: 'x'.repeat(5000) };
    expect((await post('ap1', big)).status).toBe(413);
    expect(decideApproval).not.toHaveBeenCalled();
  });

  it('requires auth and rejects other POST paths', async () => {
    const noAuth = await fetch(`${base}/v1/approvals/ap1/decision`, { method: 'POST' });
    expect(noAuth.status).toBe(401);
    const other = await fetch(`${base}/v1/me`, { method: 'POST' });
    expect(other.status).toBe(404);
  });
});

describe('GET /v1/approvals validation', () => {
  it('rejects bad params', async () => {
    expect((await get('/v1/approvals?status=bogus')).status).toBe(400);
    expect((await get('/v1/approvals?threadId=nope')).status).toBe(400);
    expect((await get('/v1/approvals?after=nope')).status).toBe(400);
    expect((await get('/v1/approvals?limit=0')).status).toBe(400);
  });
});

const ACTION = { tool_ref: 't', destination: 'https://d', arguments: { k: 1 } };

async function seed(userId: string, threadId: string, status = 'pending'): Promise<string> {
  const id = ulid();
  const taskId = ulid();
  await withUserContext(pool, userId, async (c) => {
    await c.query(
      `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, task_id, source, trust)
       VALUES ($1, 'task.created', $2, now(), $3, $4, 'agent-runtime', 'system')`,
      [ulid(), JSON.stringify({ threadId }), userId, taskId],
    );
    await c.query(
      `INSERT INTO policy.approval (id, task_id, agent_id, action, status, expires_at, user_id,
         action_hash, risk_class)
       VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour', $6, '\\x0a0b', 'write')`,
      [id, taskId, ulid(), JSON.stringify(ACTION), status, userId],
    );
  });
  return id;
}

/** Like seed(), but omits `status` so the column default applies. */
async function seedWithoutStatus(userId: string, threadId: string): Promise<string> {
  const id = ulid();
  const taskId = ulid();
  await withUserContext(pool, userId, async (c) => {
    await c.query(
      `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, task_id, source, trust)
       VALUES ($1, 'task.created', $2, now(), $3, $4, 'agent-runtime', 'system')`,
      [ulid(), JSON.stringify({ threadId }), userId, taskId],
    );
    await c.query(
      `INSERT INTO policy.approval (id, task_id, agent_id, action, expires_at, user_id,
         action_hash, risk_class)
       VALUES ($1, $2, $3, $4, now() + interval '1 hour', $5, '\\x0a0b', 'write')`,
      [id, taskId, ulid(), JSON.stringify(ACTION), userId],
    );
  });
  return id;
}

type Page = {
  approvals: {
    id: string;
    threadId: string;
    actionHash: string;
    action: unknown;
    status: string;
  }[];
  nextAfter: string | null;
};

describe.skipIf(!hasDb)('GET /v1/approvals (requires DATABASE_URL)', () => {
  it('lists pending only, filters by thread, paginates and isolates users', async () => {
    const thread = ulid();
    const first = await seed(USER_A, thread);
    const second = await seed(USER_A, thread);
    await seed(USER_A, thread, 'approved');
    await seed(USER_A, ulid());
    await seed(USER_B, thread);
    const body = (await (await get(`/v1/approvals?threadId=${thread}`)).json()) as Page;
    expect(body.approvals.map((a) => a.id)).toEqual([first, second]);
    expect(body.approvals[0]?.actionHash).toBe('0a0b');
    expect(body.approvals[0]?.action).toEqual({
      toolRef: 't',
      destination: 'https://d',
      arguments: { k: 1 },
    });
    expect(body.nextAfter).toBeNull();
    const page = (await (await get(`/v1/approvals?threadId=${thread}&limit=1`)).json()) as Page;
    expect(page.nextAfter).toBe(first);
    const rest = await get(`/v1/approvals?threadId=${thread}&after=${first}`);
    const next = (await rest.json()) as Page;
    expect(next.approvals.map((a) => a.id)).toEqual([second]);
    const approved = await get(`/v1/approvals?threadId=${thread}&status=approved`);
    const done = (await approved.json()) as Page;
    expect(done.approvals).toHaveLength(1);
  });

  it('returns one row per approval even with duplicate task.created events', async () => {
    const thread = ulid();
    const id = await seed(USER_A, thread);
    await withUserContext(pool, USER_A, async (c) => {
      await c.query(
        `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, task_id, source, trust)
         SELECT $1, 'task.created', $2, now(), $3, task_id, 'agent-runtime', 'system'
         FROM policy.approval WHERE id = $4`,
        [ulid(), JSON.stringify({ threadId: thread }), USER_A, id],
      );
    });
    const body = (await (await get(`/v1/approvals?threadId=${thread}`)).json()) as Page;
    expect(body.approvals.map((a) => a.id)).toEqual([id]);
  });

  it('lists an approval inserted without status as pending, isolated per user', async () => {
    const thread = ulid();
    const id = await seedWithoutStatus(USER_A, thread);
    const mine = (await (await get(`/v1/approvals?threadId=${thread}`)).json()) as Page;
    expect(mine.approvals.map((a) => [a.id, a.status])).toEqual([[id, 'pending']]);
    const theirs = (await (await get(`/v1/approvals?threadId=${thread}`, 'b')).json()) as Page;
    expect(theirs.approvals).toEqual([]);
    decideApproval.mockResolvedValue({ approved: true });
    const res = await post(id, ok);
    expect(await res.json()).toEqual({ approved: true, ruleId: null });
    expect(decideApproval).toHaveBeenCalledWith(expect.objectContaining({ approvalId: id }));
  });
});

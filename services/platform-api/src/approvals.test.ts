import { ApprovalScope } from '@magnet/guard-proto';
import type { PolicyGuard } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer, Logger } from '@magnet/service-kit';
import type { Client } from '@connectrpc/connect';
import { Code, ConnectError } from '@connectrpc/connect';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useApprovalsServer } from './approvals-harness.js';
import { toApproval } from './approvals.js';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const USER_A = ulid();
const USER_B = ulid();
const pool = {} as pg.Pool;
const { decideApproval, convertApprovalToRule, post, get, url } = useApprovalsServer(pool, {
  a: USER_A,
  b: USER_B,
});
const ok = { approve: true, actionHash: 'abc' };
const fail = (code: Code, msg = 'x'): Promise<never> => Promise.reject(new ConnectError(msg, code));

const warn = vi.fn();
const logger = { warn } as unknown as Logger;
const loggedGuard = {
  decideApproval,
  convertApprovalToRule,
} as unknown as Client<typeof PolicyGuard>;
let logServer: HttpServer;

beforeAll(async () => {
  logServer = await startHttpServer({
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
      guard: loggedGuard,
      logger,
    }),
  });
});

afterAll(async () => {
  await logServer.close();
});

beforeEach(() => {
  warn.mockReset();
});

const postLogged = (id: string, body: unknown): Promise<Response> =>
  fetch(`http://127.0.0.1:${logServer.port}/v1/approvals/${id}/decision`, {
    method: 'POST',
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    body: JSON.stringify(body),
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
      scope: ApprovalScope.ONCE,
    });
    expect(convertApprovalToRule).not.toHaveBeenCalled();
  });

  it.each([
    ['once', ApprovalScope.ONCE],
    ['run', ApprovalScope.RUN],
  ])('passes scope %s to the guard', async (scope, expected) => {
    decideApproval.mockResolvedValue({ approved: true });
    expect((await post('ap1', { ...ok, scope })).status).toBe(200);
    expect(decideApproval).toHaveBeenCalledWith(expect.objectContaining({ scope: expected }));
  });

  it.each(['forever', 1, null, 'RUN'])(
    'refuses unknown scope %j with invalid_body',
    async (scope) => {
      const res = await post('ap1', { ...ok, scope });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ code: 'invalid_body', message: expect.any(String) });
      expect(decideApproval).not.toHaveBeenCalled();
    },
  );

  it.each([
    'run_scope_not_enforcing',
    'run_scope_high_risk',
    'run_scope_needs_host',
    'run_scope_needs_run',
    'host_not_exact',
  ])('surfaces a guard refusal of run scope (%s) as a 409, not a success', async (reason) => {
    decideApproval.mockImplementation(() => fail(Code.FailedPrecondition, reason));
    const res = await post('ap1', { ...ok, scope: 'run' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: reason, message: expect.any(String) });
    expect(decideApproval).toHaveBeenCalledWith(
      expect.objectContaining({ scope: ApprovalScope.RUN }),
    );
  });

  it('maps the guard unknown_scope refusal to 400', async () => {
    decideApproval.mockImplementation(() => fail(Code.InvalidArgument, 'unknown_scope'));
    expect((await post('ap1', { ...ok, scope: 'run' })).status).toBe(400);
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
    const noAuth = await fetch(`${url()}/v1/approvals/ap1/decision`, { method: 'POST' });
    expect(noAuth.status).toBe(401);
    const other = await fetch(`${url()}/v1/me`, { method: 'POST' });
    expect(other.status).toBe(404);
  });
});

describe('guard failure logging', () => {
  it('logs one warn for a failed decide, without the token or body', async () => {
    decideApproval.mockImplementation(() => fail(Code.Unavailable, 'idp_unavailable'));
    const res = await postLogged('ap1', ok);
    expect(res.status).toBe(502);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      {
        event: 'guard.approval_call_failed',
        op: 'decide',
        code: 'Unavailable',
        reason: 'idp_unavailable',
        approvalId: 'ap1',
      },
      'guard call failed',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('good-a');
  });

  it('logs non_connect for a plain error on decide, with no reason', async () => {
    decideApproval.mockRejectedValue(new Error('boom'));
    await postLogged('ap1', ok);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      { event: 'guard.approval_call_failed', op: 'decide', code: 'non_connect', approvalId: 'ap1' },
      'guard call failed',
    );
  });

  it('logs one warn for a failed convert, while the decision still succeeds', async () => {
    decideApproval.mockResolvedValue({ approved: true });
    convertApprovalToRule.mockImplementation(() =>
      fail(Code.FailedPrecondition, 'not_convertible'),
    );
    const res = await postLogged('ap1', { ...ok, alwaysAllow: true });
    expect(res.status).toBe(200);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      {
        event: 'guard.approval_call_failed',
        op: 'convert',
        code: 'FailedPrecondition',
        reason: 'not_convertible',
        approvalId: 'ap1',
      },
      'guard call failed',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('good-a');
  });

  it('logs nothing on a successful decision', async () => {
    decideApproval.mockResolvedValue({ approved: true });
    convertApprovalToRule.mockResolvedValue({ ruleId: 'r1' });
    expect((await postLogged('ap1', { ...ok, alwaysAllow: true })).status).toBe(200);
    expect(warn).not.toHaveBeenCalled();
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

describe('toApproval convertibility', () => {
  const row = {
    id: 'ap1',
    task_id: 't1',
    agent_id: 'ag1',
    thread_id: null,
    action: { tool_ref: 'web_fetch@1:fetch', destination: 'https://example.com' },
    risk_class: 'low',
    action_hash: 'abc',
    status: 'pending',
    expires_at: new Date(0),
    decided_at: null,
    convertible: null,
    not_convertible_reason: null,
    origin: null,
    run_id: null,
  };

  it('passes the guard-recorded flag and reason through', () => {
    expect(toApproval({ ...row, convertible: true })).toMatchObject({ convertible: true });
    expect(
      toApproval({ ...row, convertible: false, not_convertible_reason: 'not_convertible' }),
    ).toMatchObject({ convertible: false, notConvertibleReason: 'not_convertible' });
  });

  it('keeps origin known, empty and unknown distinct and returns the run id', () => {
    const known = [{ host: 'a.example', firstSeen: '2026-01-01T00:00:00Z', via: 'fetch' }];
    expect(toApproval({ ...row, origin: known, run_id: 'r1' })).toMatchObject({
      origin: known,
      runId: 'r1',
    });
    expect(toApproval({ ...row, origin: [] })).toMatchObject({ origin: [], runId: null });
    expect(toApproval(row)).toMatchObject({ origin: null, runId: null });
    expect(toApproval({ ...row, origin: { host: 'x' } })).toMatchObject({ origin: null });
  });

  it('lists the pull-request stage and ask-once flag, unmarked for older rows', () => {
    expect(toApproval({ ...row, pr_stage: 'open_pr', pr_ask_once: true })).toMatchObject({
      prStage: 'open_pr',
      prAskOnce: true,
    });
    expect(toApproval(row)).toMatchObject({ prStage: null, prAskOnce: false });
  });

  it('omits both for rows recorded before the guard stored them', () => {
    const out = toApproval(row);
    expect(out).not.toHaveProperty('convertible');
    expect(out).not.toHaveProperty('notConvertibleReason');
  });
});

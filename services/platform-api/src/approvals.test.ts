import { Code, ConnectError } from '@connectrpc/connect';
import type pg from 'pg';
import { ulid } from 'ulid';
import { describe, expect, it } from 'vitest';
import { useApprovalsServer } from './approvals-harness.js';

const USER_A = ulid();
const USER_B = ulid();
const pool = {} as pg.Pool;
const { decideApproval, convertApprovalToRule, post, get, url } = useApprovalsServer(pool, {
  a: USER_A,
  b: USER_B,
});
const ok = { approve: true, actionHash: 'abc' };
const fail = (code: Code, msg = 'x'): Promise<never> => Promise.reject(new ConnectError(msg, code));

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
    const noAuth = await fetch(`${url()}/v1/approvals/ap1/decision`, { method: 'POST' });
    expect(noAuth.status).toBe(401);
    const other = await fetch(`${url()}/v1/me`, { method: 'POST' });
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

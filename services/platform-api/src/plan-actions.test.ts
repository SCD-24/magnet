import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { PlanDetail } from '@magnet/api-contract/plan-view';
import { fakePool } from '@magnet/db/testing';
import { ulid } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import { dispatchPlanActions, isPlanActionRoute } from './plan-actions.js';
import { dispatchPlans, isPlansRoute } from './plans.js';

const USER = ulid();
const PLAN = ulid();
const FINDING = ulid();
const VERSION = 'f'.repeat(32);
const APPROVE_URL = `/v1/plans/${PLAN}/approve`;
const CLEAR_URL = `/v1/plans/${PLAN}/risk/clear`;
const ACK_URL = `/v1/plans/${PLAN}/findings/${FINDING}/acknowledge`;

/** A refusal as the pg driver raises it for RAISE EXCEPTION. */
const refusal = (message: string) => Object.assign(new Error(message), { code: 'P0001' });

/** A pool whose plan function call answers `fn` (an Error rejects). */
function pool(fn: () => unknown = () => [{}]) {
  return fakePool({ handler: (sql) => (sql.includes('SELECT runtime.plan_') ? fn() : undefined) });
}

function request(url: string, body: unknown, method = 'POST') {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  return Object.assign(Readable.from(raw), { method, url }) as unknown as IncomingMessage;
}

async function call(p: ReturnType<typeof fakePool>, url: string, body: unknown) {
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const sendDetail = vi.fn(() => Promise.resolve());
  const out = dispatchPlanActions(
    { pool: p.pool },
    USER,
    request(url, body),
    url,
    res as unknown as ServerResponse,
    sendDetail,
  );
  await out;
  const sent = res.end.mock.calls[0]?.[0];
  return {
    status: res.writeHead.mock.calls[0]?.[0] as number | undefined,
    body: sent === undefined ? undefined : (JSON.parse(String(sent)) as Record<string, unknown>),
    sendDetail,
  };
}

/** The plan function calls, with the statements around them. */
const fnCalls = (p: ReturnType<typeof fakePool>) =>
  p.calls.filter((c) => c.sql.startsWith('SELECT runtime.plan_'));

describe('plan action routes', () => {
  it('matches POST on exactly the three action paths', () => {
    for (const url of [APPROVE_URL, CLEAR_URL, ACK_URL]) {
      expect(isPlanActionRoute('POST', url)).toBe(true);
      expect(isPlansRoute('POST', url)).toBe(true);
      expect(isPlansRoute('GET', url)).toBe(false);
    }
    expect(isPlansRoute('POST', `/v1/plans/${PLAN}`)).toBe(false);
    expect(isPlansRoute('POST', `/v1/plans/${PLAN}/approve/x`)).toBe(false);
    expect(isPlansRoute('POST', `/v1/plans/${PLAN}/findings/${FINDING}`)).toBe(false);
  });

  it.each([
    [APPROVE_URL, { version: VERSION }, 'SELECT runtime.plan_approve($1, $2)', [PLAN, VERSION]],
    [
      CLEAR_URL,
      { flags: ['deletes_data'], version: VERSION },
      'SELECT runtime.plan_clear_risk($1, $2::text[], $3)',
      [PLAN, ['deletes_data'], VERSION],
    ],
    [ACK_URL, {}, 'SELECT runtime.plan_ack_finding($1, $2)', [PLAN, FINDING]],
  ])(
    '%s calls its function in the user context, then answers the detail',
    async (url, b, sql, params) => {
      const p = pool();
      const { sendDetail, status } = await call(p, url, b);
      expect(p.calls.map((c) => c.sql)).toEqual([
        'BEGIN',
        "SELECT set_config('app.user_id', $1, true)",
        sql,
        'COMMIT',
      ]);
      expect(p.calls[1]?.params).toEqual([USER]);
      expect(p.calls[2]?.params).toEqual(params);
      expect(sendDetail).toHaveBeenCalledWith(PLAN);
      expect(status).toBeUndefined();
    },
  );

  it.each([
    ['plan_not_found', 404],
    ['plan_finding_unknown', 404],
    ['plan_not_open', 409],
    ['plan_not_waiting', 409],
    ['plan_changed', 409],
    ['plan_invalid', 422],
  ])('answers the refusal %s with %i and no detail', async (code, httpStatus) => {
    const p = pool(() => refusal(code));
    const { status, body, sendDetail } = await call(p, APPROVE_URL, { version: VERSION });
    expect([status, body?.code]).toEqual([httpStatus, code]);
    expect(typeof body?.message).toBe('string');
    expect(sendDetail).not.toHaveBeenCalled();
    expect(p.calls.at(-1)?.sql).toBe('ROLLBACK');
  });

  it.each([
    [APPROVE_URL, {}, 'version'],
    [APPROVE_URL, { version: VERSION, user_id: USER }, 'user_id'],
    [CLEAR_URL, { flags: ['deletes_data'] }, 'version'],
    [CLEAR_URL, { flags: ['not_a_flag'], version: VERSION }, 'flags.0'],
    [ACK_URL, { version: VERSION }, 'version'],
    [APPROVE_URL, undefined, 'body'],
  ])('answers 422 invalid_body for %s %j and calls nothing', async (url, b, field) => {
    const p = pool();
    const { status, body, sendDetail } = await call(p, url, b);
    expect([status, body?.code]).toEqual([422, 'invalid_body']);
    expect(body?.fields).toContain(field);
    expect(p.calls).toHaveLength(0);
    expect(sendDetail).not.toHaveBeenCalled();
  });

  it.each([`/v1/plans/not-an-id/approve`, `/v1/plans/${PLAN}/findings/nope/acknowledge`])(
    'answers 400 invalid_id for %s',
    async (url) => {
      const p = pool();
      const { status, body } = await call(p, url, {});
      expect([status, body?.code]).toEqual([400, 'invalid_id']);
      expect(p.calls).toHaveLength(0);
    },
  );

  it('sends a P0001 with an unknown message, or any other error, to the error path unechoed', async () => {
    for (const err of [refusal('secret detail'), new Error('connection lost')]) {
      const p = pool(() => err);
      const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
      const out = dispatchPlanActions(
        { pool: p.pool },
        USER,
        request(APPROVE_URL, { version: VERSION }),
        APPROVE_URL,
        res as unknown as ServerResponse,
        () => Promise.resolve(),
      );
      await expect(out).rejects.toBe(err);
      expect(res.writeHead).not.toHaveBeenCalled();
      expect(res.end).not.toHaveBeenCalled();
    }
  });

  it('answers the fresh PlanDetail through dispatchPlans after an approval', async () => {
    const at = new Date('2026-01-01T00:00:00Z');
    const row = {
      ...{
        id: PLAN,
        agent_id: ulid(),
        repo_key: 'git.example.org/team/app',
        repo_label: 'team/app',
      },
      ...{ status: 'open', status_reason: null, question: null, request: 'r', goal: 'g' },
      ...{ out_of_scope: '', assumptions: '', impact: '', base_ref: null, base_sha: null },
      ...{ branch: null, risk: { deletes_data: true }, approval_required: true, approved_at: at },
      ...{ ship_mode: null, pr_url: null, pr_number: null, pushed_sha: null, tainted: false },
      ...{ version: VERSION, ack_pending: false, thread_ids: [], created_at: at, updated_at: at },
    };
    const p = fakePool({
      handler: (sql) => {
        if (sql.includes('SELECT runtime.plan_approve')) return [{}];
        if (sql.includes('runtime.plan_version(p.id)')) return [row];
        return undefined;
      },
    });
    const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
    const req = request(APPROVE_URL, { version: VERSION });
    await dispatchPlans({ pool: p.pool }, USER, req, APPROVE_URL, res as unknown as ServerResponse);
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(200);
    const detail = PlanDetail.parse(JSON.parse(String(res.end.mock.calls[0]?.[0])));
    expect(detail).toMatchObject({ id: PLAN, approved_at: at.toISOString(), needs: null });
    const approve = p.calls.findIndex((c) => c.sql.includes('plan_approve'));
    const read = p.calls.findIndex((c) => c.sql.includes('runtime.plan_version(p.id)'));
    expect(approve).toBeGreaterThan(-1);
    expect(read).toBeGreaterThan(approve);
    expect(fnCalls(p)).toHaveLength(1);
  });
});

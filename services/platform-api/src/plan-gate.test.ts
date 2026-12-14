import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { fakePool } from '@magnet/db/testing';
import type { Agents } from '@magnet/guard-proto';
import { ulid } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import { STEP_UP_ACR } from './channels.js';
import { dispatchPlanGate, isPlanGateRoute } from './plan-gate.js';
import type { GateCaller, PlanGateDeps } from './plan-gate.js';

const USER = ulid();
const PLAN = ulid();
const AGENT = ulid();
const COMMIT = 'a'.repeat(40);
const ACK_URL = `/v1/plans/${PLAN}/gate/acknowledge`;
const GATE_URL = `/v1/agents/${AGENT}/dev-gate`;
const SET_SQL = 'SELECT runtime.dev_agent_setting_set($1, $2, $3)';

/** A refusal as the pg driver raises it for RAISE EXCEPTION. */
const refusal = (message: string) => Object.assign(new Error(message), { code: 'P0001' });

interface Switches {
  require_gate: boolean;
  force_with_lease: boolean;
}

/**
 * A pool that keeps the agent's own switches like the store does and answers their effective
 * values; without an own require_gate that is `userGate`, the user's value. `ack` answers the ack
 * function.
 */
function pool(
  start: Partial<Switches> = {},
  ack: () => unknown = () => [{ r: { state: 'passed' } }],
  userGate = false,
) {
  const state: Switches = { require_gate: false, force_with_lease: false, ...start };
  let own = start.require_gate !== undefined;
  const p = fakePool({
    handler: (sql, params) => {
      if (sql.includes('plan_gate_ack')) return ack();
      if (sql.startsWith('SELECT runtime.dev_agent_setting_set')) {
        own ||= params[1] !== null;
        state.require_gate = (params[1] as boolean | null) ?? state.require_gate;
        state.force_with_lease = (params[2] as boolean | null) ?? state.force_with_lease;
        return [{}];
      }
      if (!sql.includes('runtime.dev_settings_for')) return undefined;
      const gate = own
        ? { value: state.require_gate, source: 'agent' }
        : { value: userGate, source: userGate ? 'user' : 'default' };
      const lease = { value: state.force_with_lease, source: 'agent' };
      return [{ r: { require_gate: gate, force_with_lease: lease } }];
    },
  });
  return { ...p, state };
}

/** Deps whose registry owns the agent, or answers NotFound for it (`owned` false). */
function deps(p: ReturnType<typeof fakePool>, owned = true, flag = true): PlanGateDeps {
  const getAgent = owned
    ? vi.fn(() => Promise.resolve({}))
    : vi.fn(() => Promise.reject(new ConnectError('no agent', Code.NotFound)));
  const agents = { getAgent } as unknown as Client<typeof Agents>;
  return { pool: p.pool, agents, nativeDevelopment: flag };
}

function request(method: string, url: string, body: unknown) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  return Object.assign(Readable.from(raw), { method, url }) as unknown as IncomingMessage;
}

/** Sends one request through dispatchPlanGate. */
async function call(
  d: PlanGateDeps,
  method: string,
  url: string,
  body?: unknown,
  acr?: string,
  authTime?: number,
) {
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const resolvedAuthTime =
    authTime ?? (acr === STEP_UP_ACR ? Math.floor(Date.now() / 1000) : undefined);
  const caller: GateCaller = { userId: USER, acr, authTime: resolvedAuthTime };
  const out = dispatchPlanGate(
    d,
    caller,
    request(method, url, body),
    url,
    res as unknown as ServerResponse,
  );
  await out;
  const sent = res.end.mock.calls[0]?.[0];
  return {
    out,
    status: res.writeHead.mock.calls[0]?.[0] as number | undefined,
    body: sent === undefined ? undefined : (JSON.parse(String(sent)) as Record<string, unknown>),
  };
}

const writes = (p: ReturnType<typeof fakePool>) => p.calls.filter((c) => c.sql === SET_SQL);

describe('gate routes', () => {
  it('match POST acknowledge and GET or PUT dev-gate only', () => {
    expect(isPlanGateRoute('POST', ACK_URL)).toBe(true);
    expect(isPlanGateRoute('GET', GATE_URL)).toBe(true);
    expect(isPlanGateRoute('PUT', GATE_URL)).toBe(true);
    expect(isPlanGateRoute('GET', ACK_URL)).toBe(false);
    expect(isPlanGateRoute('DELETE', GATE_URL)).toBe(false);
    expect(isPlanGateRoute('GET', `/v1/plans/${PLAN}`)).toBe(false);
  });

  it('are not claimed for another path', async () => {
    const { out } = await call(deps(pool()), 'GET', `/v1/agents/${AGENT}/plans`);
    expect(out).toBeNull();
  });

  it.each([
    ['POST', ACK_URL, { commit: COMMIT }],
    ['GET', GATE_URL, undefined],
    ['PUT', GATE_URL, { require_gate: true }],
  ])('answer 404 not_found for %s %s with the flag off, touching nothing', async (m, url, body) => {
    const p = pool();
    const { status, body: sent } = await call(deps(p, true, false), m, url, body);
    expect([status, sent?.code]).toEqual([404, 'not_found']);
    expect(p.calls).toHaveLength(0);
  });

  it('acknowledges the commit the user saw as platform_api_plans', async () => {
    const p = pool();
    const { status, body } = await call(deps(p), 'POST', ACK_URL, { commit: COMMIT });
    expect([status, body]).toEqual([200, { state: 'passed' }]);
    const sqls = p.calls.map((c) => c.sql);
    expect(sqls.indexOf('SET LOCAL ROLE platform_api_plans')).toBeLessThan(
      sqls.findIndex((s) => s.includes('plan_gate_ack')),
    );
    expect(p.calls.find((c) => c.sql.includes('plan_gate_ack'))?.params).toEqual([PLAN, COMMIT]);
  });

  it.each([
    ['gate_changed', 409],
    ['gate_not_waiting', 409],
    ['plan_not_found', 404],
  ])('answers %s of the ack function as %i', async (code, status) => {
    const p = pool({}, () => refusal(code));
    const sent = await call(deps(p), 'POST', ACK_URL, { commit: 'b'.repeat(40) });
    expect([sent.status, sent.body?.code]).toEqual([status, code]);
  });

  it.each([{}, { commit: 'abc' }, { commit: COMMIT, extra: 1 }])(
    'answers 422 invalid_body for the ack body %j, calling nothing',
    async (body) => {
      const p = pool();
      const sent = await call(deps(p), 'POST', ACK_URL, body);
      expect([sent.status, sent.body?.code]).toEqual([422, 'invalid_body']);
      expect(p.calls.some((c) => c.sql.includes('plan_gate_ack'))).toBe(false);
    },
  );

  it('does not turn an unknown database error into a refusal', async () => {
    const p = pool({}, () => new Error('boom'));
    await expect(call(deps(p), 'POST', ACK_URL, { commit: COMMIT })).rejects.toThrow('boom');
  });

  it('reads and changes the switches: both false at first, each change kept', async () => {
    const p = pool();
    const d = deps(p);
    expect((await call(d, 'GET', GATE_URL)).body).toEqual({
      require_gate: false,
      force_with_lease: false,
    });
    const on = await call(d, 'PUT', GATE_URL, { require_gate: true });
    expect([on.status, on.body]).toEqual([200, { require_gate: true, force_with_lease: false }]);
    const lease = await call(d, 'PUT', GATE_URL, { force_with_lease: true });
    expect(lease.body).toEqual({ require_gate: true, force_with_lease: true });
    expect(writes(p).map((c) => c.params)).toEqual([
      [AGENT, true, null],
      [AGENT, null, true],
    ]);
  });

  it('locks the user scope then the agent scope before the read of a change, not of a GET', async () => {
    const p = pool();
    const d = deps(p);
    await call(d, 'GET', GATE_URL);
    expect(p.calls.some((c) => c.sql.includes('pg_advisory_xact_lock'))).toBe(false);
    expect((await call(d, 'PUT', GATE_URL, { require_gate: true })).status).toBe(200);
    const steps = p.calls.flatMap(({ sql, params }) => {
      if (sql.includes('pg_advisory_xact_lock')) return [['lock', ...params]];
      if (sql.includes('dev_settings_for')) return [['read']];
      return ['BEGIN', 'COMMIT', SET_SQL].includes(sql) ? [[sql]] : [];
    });
    const put = steps.slice(steps.map(([s]) => s).lastIndexOf('BEGIN'));
    expect(put).toEqual([
      ['BEGIN'],
      ['lock', 'user', ''],
      ['lock', 'agent', AGENT],
      ['read'],
      [SET_SQL],
      ['read'],
      ['COMMIT'],
    ]);
  });

  it('answers 404 for an agent that is not the caller, reading and writing nothing', async () => {
    const p = pool();
    for (const [m, body] of [['GET'], ['PUT', { require_gate: true }]] as const) {
      const sent = await call(deps(p, false), m, GATE_URL, body);
      expect([sent.status, sent.body?.code]).toEqual([404, 'not_found']);
    }
    expect(p.calls.some((c) => /dev_agent_setting|dev_settings_for/.test(c.sql))).toBe(false);
  });

  it.each([{}, { require_gate: 'yes' }, { unknown: true }])(
    'answers 422 for the switch body %j',
    async (body) => {
      const sent = await call(deps(pool()), 'PUT', GATE_URL, body);
      expect([sent.status, sent.body?.code]).toEqual([422, 'invalid_body']);
    },
  );

  it('refuses to switch the requirement off without a step-up, changing nothing', async () => {
    const p = pool({ require_gate: true });
    const sent = await call(deps(p), 'PUT', GATE_URL, {
      require_gate: false,
      force_with_lease: true,
    });
    expect([sent.status, sent.body?.code]).toEqual([403, 'step_up_required']);
    expect(writes(p)).toHaveLength(0);
    expect(p.state).toEqual({ require_gate: true, force_with_lease: false });
  });

  it('switches the requirement off with a step-up', async () => {
    const p = pool({ require_gate: true });
    const sent = await call(deps(p), 'PUT', GATE_URL, { require_gate: false }, STEP_UP_ACR);
    expect([sent.status, sent.body]).toEqual([
      200,
      { require_gate: false, force_with_lease: false },
    ]);
    expect(writes(p)).toHaveLength(1);
  });

  it('needs a step-up to switch off an agent whose requirement comes from the user', async () => {
    const p = pool({}, undefined, true);
    const d = deps(p);
    expect((await call(d, 'GET', GATE_URL)).body?.['require_gate']).toBe(true);
    const sent = await call(d, 'PUT', GATE_URL, { require_gate: false });
    expect([sent.status, sent.body?.code]).toEqual([403, 'step_up_required']);
    expect(writes(p)).toHaveLength(0);
    const up = await call(d, 'PUT', GATE_URL, { require_gate: false }, STEP_UP_ACR);
    expect([up.status, up.body?.['require_gate']]).toEqual([200, false]);
    expect(writes(p).map((c) => c.params)).toEqual([[AGENT, false, null]]);
  });

  it('rejects turning require_gate off with a stale step-up auth_time', async () => {
    const p = pool({ require_gate: true });
    const stale = Math.floor(Date.now() / 1000) - 600;
    const sent = await call(deps(p), 'PUT', GATE_URL, { require_gate: false }, STEP_UP_ACR, stale);
    expect([sent.status, sent.body?.code]).toEqual([403, 'step_up_required']);
    expect(writes(p)).toHaveLength(0);
  });

  it.each([
    ['switching on', { require_gate: false }, { require_gate: true }],
    ['the force-with-lease switch', { require_gate: true }, { force_with_lease: true }],
    ['off when it is already off', { require_gate: false }, { require_gate: false }],
  ])('needs no step-up for %s', async (_name, start, body) => {
    const p = pool(start);
    const sent = await call(deps(p), 'PUT', GATE_URL, body, 'pwd');
    expect(sent.status).toBe(200);
    expect(writes(p)).toHaveLength(1);
  });
});

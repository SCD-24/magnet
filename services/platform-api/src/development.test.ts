import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  DEV_SETTING_KEYS,
  DEV_SETTINGS,
  onDevSettingKeys,
} from '@magnet/api-contract/dev-settings';
import { fakePool } from '@magnet/db/testing';
import type { Agents } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { STEP_UP_ACR } from './channels.js';
import { dispatchDevelopment, isDevelopmentRoute } from './development.js';
import type { DevelopmentDeps } from './development.js';
import type { DevSettingsCatalogue } from './development-store.js';
import { createRoutes } from './routes.js';
import type { Verifier } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const USER = ulid();
const AGENT = ulid();
const ME_URL = '/v1/me/development';
const AGENT_URL = `/v1/agents/${AGENT}/development`;
const PUT_SQL = 'SELECT runtime.dev_setting_put($1, $2, $3::jsonb, $4::jsonb) AS r';
/** Every key on, as a later catalogue may have them. */
const ALL_ON = Object.fromEntries(
  Object.entries(DEV_SETTINGS).map(([key, spec]) => [key, { ...spec, on: true }]),
) as DevSettingsCatalogue;

type Values = Record<string, unknown>;

/** A refusal as the pg driver raises it for RAISE EXCEPTION. */
const refusal = (message: string) => Object.assign(new Error(message), { code: 'P0001' });

/**
 * A pool that keeps user and agent rows and answers dev_settings_for as the store does: the agent
 * row, else the user row, else the default. `put` answers the write instead of storing it.
 */
function store(user: Values = {}, agent: Values = {}, put?: () => unknown) {
  const rows = { user: { ...user }, agent: { ...agent } };
  const resolve = (agentId: unknown) =>
    Object.fromEntries(
      DEV_SETTING_KEYS.map((key) => {
        if (agentId !== null && key in rows.agent)
          return [key, { value: rows.agent[key], source: 'agent' }];
        if (key in rows.user) return [key, { value: rows.user[key], source: 'user' }];
        return [key, { value: DEV_SETTINGS[key].default, source: 'default' }];
      }),
    );
  const p = fakePool({
    handler: (sql, params) => {
      if (sql.includes('dev_settings_for')) return [{ r: resolve(params[0]) }];
      if (sql !== PUT_SQL) return undefined;
      if (put !== undefined) return put();
      const scoped = params[0] === 'agent' ? rows.agent : rows.user;
      Object.assign(scoped, JSON.parse(String(params[2])) as Values);
      for (const key of JSON.parse(String(params[3])) as string[]) delete scoped[key];
      return [{ r: {} }];
    },
  });
  return { ...p, rows };
}

/** Deps whose registry owns the agent, or answers NotFound for it (`owned` false). */
function deps(p: ReturnType<typeof fakePool>, owned = true, flag = true): DevelopmentDeps {
  const getAgent = owned
    ? vi.fn(() => Promise.resolve({}))
    : vi.fn(() => Promise.reject(new ConnectError('no agent', Code.NotFound)));
  return {
    pool: p.pool,
    agents: { getAgent } as unknown as Client<typeof Agents>,
    nativeDevelopment: flag,
  };
}

function request(method: string, url: string, body: unknown) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  return Object.assign(Readable.from(raw), { method, url }) as unknown as IncomingMessage;
}

interface CallOpts {
  acr?: string;
  authTime?: number;
  catalogue?: DevSettingsCatalogue;
}

/** Sends one request through dispatchDevelopment. */
async function call(
  d: DevelopmentDeps,
  method: string,
  url: string,
  body?: unknown,
  o: CallOpts = {},
) {
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const authTime =
    o.authTime ?? (o.acr === STEP_UP_ACR ? Math.floor(Date.now() / 1000) : undefined);
  const caller = { userId: USER, acr: o.acr, authTime };
  const req = request(method, url, body);
  const out = dispatchDevelopment(
    d,
    caller,
    req,
    url,
    res as unknown as ServerResponse,
    o.catalogue,
  );
  await out;
  const sent = res.end.mock.calls[0]?.[0];
  return {
    out,
    status: res.writeHead.mock.calls[0]?.[0] as number | undefined,
    body: sent === undefined ? undefined : (JSON.parse(String(sent)) as Record<string, unknown>),
  };
}

const writes = (p: ReturnType<typeof fakePool>) => p.calls.filter((c) => c.sql === PUT_SQL);

describe('development settings routes', () => {
  it('match GET and PUT on the two paths only', () => {
    expect(isDevelopmentRoute('GET', ME_URL)).toBe(true);
    expect(isDevelopmentRoute('PUT', AGENT_URL)).toBe(true);
    expect(isDevelopmentRoute('POST', ME_URL)).toBe(false);
    expect(isDevelopmentRoute('GET', `/v1/agents/${AGENT}/dev-gate`)).toBe(false);
    expect(isDevelopmentRoute('GET', '/v1/me/dev-settings')).toBe(false);
  });

  it.each([
    ['GET', ME_URL, undefined],
    ['PUT', ME_URL, { set: { follow_up: false } }],
    ['GET', AGENT_URL, undefined],
    ['PUT', AGENT_URL, { set: { force_with_lease: true } }],
  ])('answer 404 not_found for %s %s with the flag off, touching nothing', async (m, url, body) => {
    const p = store();
    const sent = await call(deps(p, true, false), m, url, body);
    expect([sent.status, sent.body?.code]).toEqual([404, 'not_found']);
    expect(p.calls).toHaveLength(0);
  });

  it('reads the user level and the agent with sources, only keys that are on', async () => {
    const p = store({ follow_up_days: 3, require_gate: true }, { require_gate: false });
    const me = await call(deps(p), 'GET', ME_URL);
    expect(me.status).toBe(200);
    const values = me.body?.values as Record<string, unknown>;
    expect(Object.keys(values)).toEqual(onDevSettingKeys());

    expect(values['follow_up_days']).toEqual({ value: 3, source: 'user' });
    expect(values['require_gate']).toEqual({ value: true, source: 'user' });
    const agent = (await call(deps(p), 'GET', AGENT_URL)).body?.values as Record<string, unknown>;
    expect(agent['require_gate']).toEqual({ value: false, source: 'agent' });
    expect(agent['force_with_lease']).toEqual({ value: false, source: 'default' });
  });

  it('writes the user scope and the agent scope, answering the new view', async () => {
    const p = store();
    const me = await call(deps(p), 'PUT', ME_URL, { set: { follow_up_days: 9 } });
    expect([me.status, (me.body?.values as Values)['follow_up_days']]).toEqual([
      200,
      { value: 9, source: 'user' },
    ]);
    await call(deps(p), 'PUT', AGENT_URL, { set: { force_with_lease: true } });
    expect(writes(p).map((c) => c.params)).toEqual([
      ['user', '', '{"follow_up_days":9}', '[]'],
      ['agent', AGENT, '{"force_with_lease":true}', '[]'],
    ]);
    const sqls = p.calls.map((c) => c.sql);
    expect(sqls.indexOf('SET LOCAL ROLE platform_api_plans')).toBeLessThan(sqls.indexOf(PUT_SQL));
  });

  it.each([
    ['the user level', ME_URL, [['user', '']]],
    [
      'an agent',
      AGENT_URL,
      [
        ['user', ''],
        ['agent', AGENT],
      ],
    ],
  ])('locks the scopes of %s in its transaction before reading them', async (_n, url, locks) => {
    const p = store();
    expect((await call(deps(p), 'PUT', url, { set: { require_gate: true } })).status).toBe(200);
    const steps = p.calls.flatMap(({ sql, params }) => {
      if (sql.includes('pg_advisory_xact_lock')) return [['lock', ...params]];
      if (sql.includes('dev_settings_for')) return [['read']];
      return ['BEGIN', 'COMMIT', PUT_SQL].includes(sql) ? [[sql]] : [];
    });
    const lockSteps = locks.map((l) => ['lock', ...l]);
    expect(steps.slice(0, locks.length + 2)).toEqual([['BEGIN'], ...lockSteps, ['read']]);
    expect(steps.filter(([s]) => s === 'lock')).toEqual(lockSteps);
    expect(steps.at(-1)).toEqual(['COMMIT']);
  });

  it.each([
    ['invalid_body', 400, ME_URL, {}],
    ['invalid_body', 400, ME_URL, { set: { follow_up: true }, x: 1 }],
    ['setting_unknown', 422, ME_URL, { set: { standards: 'x' } }],
    ['setting_unknown', 422, ME_URL, { clear: ['standards'] }],
    ['setting_unknown', 422, ME_URL, { set: { nope: 1 } }],
    ['setting_scope', 422, AGENT_URL, { set: { follow_up: false } }],
    ['setting_scope', 422, ME_URL, { set: { no_checks: true } }],
    ['setting_scope', 422, AGENT_URL, { clear: ['no_checks'] }],
    ['setting_invalid', 422, ME_URL, { set: { follow_up_days: 0 } }],
    ['setting_invalid', 422, AGENT_URL, { set: { require_gate: 'yes' } }],
  ])('answers %s (%i) on %s for %j, writing nothing', async (code, status, url, body) => {
    const p = store();
    const sent = await call(deps(p), 'PUT', url, body);
    expect([sent.status, sent.body?.code]).toEqual([status, code]);
    expect(writes(p)).toHaveLength(0);
  });

  it('answers 400 invalid_id for an agent id that is not a ULID', async () => {
    const sent = await call(deps(store()), 'GET', '/v1/agents/nope/development');
    expect([sent.status, sent.body?.code]).toEqual([400, 'invalid_id']);
  });

  it.each([
    ['setting_scope', 422],
    ['setting_invalid', 422],
    ['setting_cap', 409],
  ])('answers the store refusal %s as %i', async (code, status) => {
    const p = store({}, {}, () => refusal(code));
    const sent = await call(deps(p), 'PUT', ME_URL, { set: { follow_up: true } });
    expect([sent.status, sent.body?.code]).toEqual([status, code]);
  });

  it('does not turn an unknown database error into a refusal', async () => {
    const p = store({}, {}, () => new Error('boom'));
    await expect(call(deps(p), 'PUT', ME_URL, { set: { follow_up: true } })).rejects.toThrow(
      'boom',
    );
  });

  it('answers 404 for an agent that is not the caller, reading and writing nothing', async () => {
    const p = store();
    for (const [m, body] of [['GET'], ['PUT', { set: { force_with_lease: true } }]] as const) {
      const sent = await call(deps(p, false), m, AGENT_URL, body);
      expect([sent.status, sent.body?.code]).toEqual([404, 'not_found']);
    }
    expect(p.calls).toHaveLength(0);
  });

  it('refuses a loosening without a step-up, writing nothing, and writes it with one', async () => {
    const p = store({}, { require_gate: true });
    const body = { set: { require_gate: false, force_with_lease: true } };
    const refused = await call(deps(p), 'PUT', AGENT_URL, body, { acr: 'pwd' });
    expect([refused.status, refused.body?.code]).toEqual([403, 'step_up_required']);
    expect(writes(p)).toHaveLength(0);
    const done = await call(deps(p), 'PUT', AGENT_URL, body, { acr: STEP_UP_ACR });
    expect(done.status).toBe(200);
    expect(p.rows.agent).toEqual({ require_gate: false, force_with_lease: true });
  });

  it.each([
    ['require_gate', true, false, true],
    ['require_gate', false, true, false],
    ['plan_approval', 'always', 'risky', true],
    ['plan_approval', 'risky', 'never', true],
    ['plan_approval', 'risky', 'always', false],
    ['plan_approval', 'never', 'risky', false],
    ['plan_approval_tasks', 5, 0, true],
    ['plan_approval_tasks', 5, 9, true],
    ['plan_approval_tasks', 0, 5, false],
    ['plan_approval_tasks', 9, 5, false],
    ['review_mode', 'per_wave', 'off', true],
    ['review_mode', 'off', 'before_ship', false],
    ['gate_clauses_off', [], ['checks'], true],
    ['gate_clauses_off', ['checks'], [], false],
  ])('judges %s %j to %j at the user level (step-up needed: %s)', async (key, from, to, needs) => {
    const p = store({ [key]: from });
    const sent = await call(deps(p), 'PUT', ME_URL, { set: { [key]: to } }, { catalogue: ALL_ON });
    expect(sent.status).toBe(needs ? 403 : 200);
    expect(writes(p)).toHaveLength(needs ? 0 : 1);
  });

  it('judges a host added to registry_hosts a loosening, a host removed not', async () => {
    const add = store({ registry_hosts: ['a.example.org'] });
    const set = { registry_hosts: ['a.example.org', 'b.example.org'] };
    expect((await call(deps(add), 'PUT', ME_URL, { set }, { catalogue: ALL_ON })).status).toBe(403);
    const drop = store({ registry_hosts: ['a.example.org'] });
    const none = { set: { registry_hosts: [] } };
    expect((await call(deps(drop), 'PUT', ME_URL, none, { catalogue: ALL_ON })).status).toBe(200);
  });

  it.each([
    [
      'review_mode that hid a user-level off',
      { review_mode: 'off' },
      { review_mode: 'before_ship' },
      'review_mode',
    ],
    [
      'require_gate true over a user-level false',
      { require_gate: false },
      { require_gate: true },
      'require_gate',
    ],
  ])('judges clearing an agent override of %s a loosening', async (_n, user, agent, key) => {
    const p = store(user, agent);
    const body = { clear: [key] };
    const refused = await call(deps(p), 'PUT', AGENT_URL, body, { catalogue: ALL_ON });
    expect([refused.status, refused.body?.code]).toEqual([403, 'step_up_required']);
    expect(writes(p)).toHaveLength(0);
    const done = await call(deps(p), 'PUT', AGENT_URL, body, {
      catalogue: ALL_ON,
      acr: STEP_UP_ACR,
    });
    expect(done.status).toBe(200);
    expect(p.rows.agent).toEqual({});
  });

  it.each([
    [
      'clearing an agent override that loosened',
      { require_gate: true },
      { require_gate: false },
      ['require_gate'],
    ],
    ['clearing a key the agent has no row of', { require_gate: false }, {}, ['require_gate']],
  ])('needs no step-up for %s', async (_n, user, agent, clear) => {
    const p = store(user, agent);
    const sent = await call(deps(p), 'PUT', AGENT_URL, { clear });
    expect(sent.status).toBe(200);
    expect(writes(p)).toHaveLength(1);
  });

  it('judges clearing a user-level require_gate true a loosening (the default is false)', async () => {
    const p = store({ require_gate: true });
    const sent = await call(deps(p), 'PUT', ME_URL, { clear: ['require_gate'] });
    expect([sent.status, sent.body?.code]).toEqual([403, 'step_up_required']);
  });

  it('rejects a stale step-up auth_time when loosening a safeguard', async () => {
    const p = store({ require_gate: true });
    const stale = Math.floor(Date.now() / 1000) - 600;
    const sent = await call(
      deps(p),
      'PUT',
      ME_URL,
      { clear: ['require_gate'] },
      { acr: STEP_UP_ACR, authTime: stale },
    );
    expect([sent.status, sent.body?.code]).toEqual([403, 'step_up_required']);
  });
});

describe('development settings through the routes', () => {
  const p = store({}, { require_gate: true });
  const verifier: Verifier = {
    async verify(input) {
      const id = await stubVerifier.verify(input);
      const nowSec = Math.floor(Date.now() / 1000);
      return (input ?? '').includes('good-up') ? { ...id, acr: 'stepup', authTime: nowSec } : id;
    },
  };
  let server: HttpServer;
  let base: string;

  beforeAll(async () => {
    server = await startHttpServer({
      ...{ service: 'platform-api', port: 0, host: '127.0.0.1' },
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier,
        userDirectory: stubDirectory({ a: USER, up: USER }),
        ...deps(p),
        webOrigin: 'https://app.example.org',
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.close());

  const put = (user: string) =>
    fetch(`${base}${AGENT_URL}`, {
      method: 'PUT',
      headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
      body: JSON.stringify({ set: { require_gate: false } }),
    });

  it('refuses the loosening for a caller without a step-up and writes it with one', async () => {
    const refused = await put('a');
    expect([refused.status, ((await refused.json()) as Values)['code']]).toEqual([
      403,
      'step_up_required',
    ]);
    expect(writes(p)).toHaveLength(0);
    expect((await put('up')).status).toBe(200);
    expect(p.rows.agent).toEqual({ require_gate: false });
  });
});

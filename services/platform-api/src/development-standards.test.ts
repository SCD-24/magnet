import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { fakePool } from '@magnet/db/testing';
import type { Agents } from '@magnet/guard-proto';
import { ulid } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import { dispatchDevelopment, isDevelopmentRoute } from './development.js';
import type { DevelopmentDeps } from './development.js';
import { dispatchStandardsDecide, isStandardsDecideRoute } from './development-standards.js';

const USER = ulid();
const AGENT = ulid();
const PLAN = ulid();
const ME_URL = '/v1/me/development/standards';
const AGENT_URL = `/v1/agents/${AGENT}/development/standards`;
const DECIDE_URL = `/v1/plans/${PLAN}/standards/decide`;
const SHA = 'a'.repeat(64);
const PUT_SQL = 'SELECT runtime.dev_setting_put($1, $2, $3::jsonb, $4::jsonb) AS r';
const DECIDE_SQL = 'SELECT runtime.repo_standard_decide($1, $2, $3)';
const DOC = { coding: { max_file_lines: 400 }, testing: { tests_with_change: true } };

/** A refusal as the pg driver raises it for RAISE EXCEPTION. */
const refusal = (message: string) => Object.assign(new Error(message), { code: 'P0001' });

/** A pool whose standards row holds `stored` (no row when undefined); decide answers `decide`. */
function store(stored?: unknown, decide?: Error) {
  return fakePool({
    handler: (sql) => {
      if (sql.includes('FROM runtime.dev_setting')) {
        return stored === undefined ? [] : [{ value: stored }];
      }
      if (sql === DECIDE_SQL) return decide ?? [{}];
      return undefined;
    },
  });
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

/** What the response was sent as. */
function sentOf(res: { writeHead: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> }) {
  const sent = res.end.mock.calls[0]?.[0];
  return {
    status: res.writeHead.mock.calls[0]?.[0] as number | undefined,
    body: sent === undefined ? undefined : (JSON.parse(String(sent)) as Record<string, unknown>),
  };
}

/** Sends one request through dispatchDevelopment. */
async function call(d: DevelopmentDeps, method: string, url: string, body?: unknown) {
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const req = request(method, url, body);
  await dispatchDevelopment(d, { userId: USER }, req, url, res as unknown as ServerResponse);
  return sentOf(res);
}

/** Sends one request through dispatchStandardsDecide; `detail` answers the fresh plan detail. */
async function decide(d: DevelopmentDeps, body: unknown, detail = vi.fn(() => Promise.resolve())) {
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const req = request('POST', DECIDE_URL, body);
  await dispatchStandardsDecide(d, USER, req, DECIDE_URL, res as unknown as ServerResponse, detail);
  return { ...sentOf(res), detail };
}

const writes = (p: ReturnType<typeof fakePool>) => p.calls.filter((c) => c.sql === PUT_SQL);

describe('development standards routes', () => {
  it('match GET and PUT on the two paths and POST on the decide path only', () => {
    expect(isDevelopmentRoute('GET', ME_URL)).toBe(true);
    expect(isDevelopmentRoute('PUT', AGENT_URL)).toBe(true);
    expect(isDevelopmentRoute('POST', ME_URL)).toBe(false);
    expect(isDevelopmentRoute('GET', `${AGENT_URL}/x`)).toBe(false);
    expect(isStandardsDecideRoute('POST', DECIDE_URL)).toBe(true);
    expect(isStandardsDecideRoute('GET', DECIDE_URL)).toBe(false);
  });

  it.each([
    ['GET', ME_URL, undefined],
    ['PUT', ME_URL, { doc: DOC }],
    ['GET', AGENT_URL, undefined],
    ['PUT', AGENT_URL, { doc: DOC }],
    ['POST', DECIDE_URL, { sha256: SHA, approve: true }],
  ])('answer 404 not_found for %s %s with the flag off, touching nothing', async (m, url, body) => {
    const p = store();
    const off = deps(p, true, false);
    const sent = m === 'POST' ? await decide(off, body) : await call(off, m, url, body);
    expect([sent.status, sent.body?.code]).toEqual([404, 'not_found']);
    expect(p.calls).toHaveLength(0);
  });

  it('reads the stored document, and {} when none or when the stored value fails the catalogue', async () => {
    expect((await call(deps(store(DOC)), 'GET', ME_URL)).body).toEqual({ doc: DOC });
    expect((await call(deps(store()), 'GET', ME_URL)).body).toEqual({ doc: {} });
    const bad = store({ coding: { max_file_lines: 1 } });
    expect((await call(deps(bad), 'GET', AGENT_URL)).body).toEqual({ doc: {} });
    const p = store(DOC);
    await call(deps(p), 'GET', AGENT_URL);
    expect(p.calls.some((c) => c.params[0] === 'agent' && c.params[1] === AGENT)).toBe(true);
  });

  it('stores a document as the setting standards at the user and the agent level', async () => {
    const p = store();
    const me = await call(deps(p), 'PUT', ME_URL, { doc: DOC });
    const agent = await call(deps(p), 'PUT', AGENT_URL, { doc: DOC });
    expect([me.status, me.body, agent.status]).toEqual([200, { doc: DOC }, 200]);
    expect(writes(p).map((c) => c.params)).toEqual([
      ['user', '', JSON.stringify({ standards: DOC }), '[]'],
      ['agent', AGENT, JSON.stringify({ standards: DOC }), '[]'],
    ]);
    expect(p.calls.some((c) => c.sql === 'SET LOCAL ROLE platform_api_plans')).toBe(true);
  });

  it('clears the setting for a document that sets nothing', async () => {
    const p = store();
    const sent = await call(deps(p), 'PUT', ME_URL, { doc: { coding: {} } });
    expect([sent.status, sent.body]).toEqual([200, { doc: { coding: {} } }]);
    expect(writes(p).map((c) => c.params)).toEqual([['user', '', '{}', '["standards"]']]);
  });

  it.each([
    [{ doc: { coding: { max_file_lines: 1 } } }, 'doc.coding.max_file_lines'],
    [{ doc: { coding: { unknown_key: true } } }, 'doc.coding.unknown_key'],
    [{ doc: { nope: {} } }, 'doc.nope'],
    [{}, 'doc'],
  ])('answers 422 standards_invalid with the path of the first problem for %j', async (b, path) => {
    const p = store();
    const sent = await call(deps(p), 'PUT', ME_URL, b);
    expect([sent.status, sent.body?.code, sent.body?.path]).toEqual([
      422,
      'standards_invalid',
      path,
    ]);
    expect(writes(p)).toHaveLength(0);
  });

  it('answers 404 for an agent that is not the caller, touching no standards', async () => {
    const p = store(DOC);
    const get = await call(deps(p, false), 'GET', AGENT_URL);
    const put = await call(deps(p, false), 'PUT', AGENT_URL, { doc: DOC });
    expect([get.status, put.status]).toEqual([404, 404]);
    expect(p.calls).toHaveLength(0);
  });

  it('answers 400 invalid_id for an agent id that is not a ULID', async () => {
    const sent = await call(deps(store()), 'GET', '/v1/agents/nope/development/standards');
    expect([sent.status, sent.body?.code]).toEqual([400, 'invalid_id']);
  });
});

describe('POST /v1/plans/:id/standards/decide', () => {
  it('calls the function with the plan, the sha256 and the decision, then sends the detail', async () => {
    const p = store();
    const sent = await decide(deps(p), { sha256: SHA, approve: false });
    expect(p.calls.find((c) => c.sql === DECIDE_SQL)?.params).toEqual([PLAN, SHA, false]);
    expect(sent.detail).toHaveBeenCalledWith(PLAN);
    expect(sent.status).toBeUndefined();
  });

  it.each([
    [{ sha256: 'short', approve: true }],
    [{ sha256: SHA }],
    [{ sha256: SHA, approve: true, key: 'k' }],
  ])('answers 422 invalid_body for %j, calling nothing', async (b) => {
    const p = store();
    const sent = await decide(deps(p), b);
    expect([sent.status, sent.body?.code]).toEqual([422, 'invalid_body']);
    expect(p.calls).toHaveLength(0);
    expect(sent.detail).not.toHaveBeenCalled();
  });

  it.each([
    ['standards_changed', 409],
    ['standards_none', 404],
    ['plan_not_found', 404],
  ])('answers %s as %i, sending no detail', async (code, status) => {
    const sent = await decide(deps(store(undefined, refusal(code))), {
      sha256: SHA,
      approve: true,
    });
    expect([sent.status, sent.body?.code]).toEqual([status, code]);
    expect(sent.detail).not.toHaveBeenCalled();
  });

  it('lets any other database error go to the error path', async () => {
    const boom = Object.assign(new Error('down'), { code: '57P01' });
    await expect(decide(deps(store(undefined, boom)), { sha256: SHA, approve: true })).rejects.toBe(
      boom,
    );
  });
});

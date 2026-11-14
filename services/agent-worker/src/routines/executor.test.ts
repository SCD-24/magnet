import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakePool } from '@magnet/db/testing';
import { ROUTINE_MUTATION_ACTIONS } from '@magnet/runtime-contracts';
import type { RoutineActionRequest, RoutineActionResponse } from '@magnet/runtime-contracts';
import { createRoutinesClient, ROUTINE_ACTION_PATH, ROUTINES_API_TIMEOUT_MS } from './client.js';
import type { RoutinesClient } from './client.js';
import {
  executeRoutines,
  ROUTINES_FAILED_TEXT,
  ROUTINES_NOT_CONFIGURED_TEXT,
  ROUTINES_UNATTENDED_TEXT,
} from './executor.js';
import type { RoutinesCall } from './executor.js';

const USER = '01HZY000000000000000000AB1';
const AGENT = '01HZY000000000000000000CD2';
const TASK = '01HZY000000000000000000EF3';
const REQUEST = '01HZY000000000000000000GH4';
const DECISION = '01HZY000000000000000000JK5';
const ROUTINE_ID = '01HZY000000000000000000MN6';
const NEW_ROUTINE = { name: 'Digest', cron: '0 9 * * *', timezone: 'UTC', prompt: 'summarise' };
const NOT_FOUND = { ok: false, text: 'not_found: routine not found' } as const;

/** A fake platform-api client answering every request with `answer`, recording what it got. */
function fakeOwner(answer: () => Promise<RoutineActionResponse>) {
  const sent: RoutineActionRequest[] = [];
  const client: RoutinesClient = {
    executeAction: (req) => {
      sent.push(req);
      return answer();
    },
  };
  return { client, sent };
}

/** One mutation call as tools.ts builds it after an ALLOW, with overrides. */
function call(action: string, over: Partial<RoutinesCall> = {}) {
  const { pool, calls } = fakePool();
  const warn = vi.fn();
  const routinesCall: RoutinesCall = {
    ...{ pool, userId: USER, agentId: AGENT, taskId: TASK, unattended: false },
    ...{ requestId: REQUEST, decisionId: DECISION, toolRef: `routines@1:${action}`, action },
    ...{ input: action === 'create' ? NEW_ROUTINE : { routine_id: ROUTINE_ID } },
    logger: { warn },
    ...over,
  };
  return { routinesCall, queries: calls, warn };
}

describe('executeRoutines mutations through platform-api', () => {
  it.each(ROUTINE_MUTATION_ACTIONS)(
    'sends %s with the trusted ids and the proposed arguments, never touching the database',
    async (action) => {
      const result = { routine: { id: ROUTINE_ID } };
      const owner = fakeOwner(() => Promise.resolve({ ok: true, result }));
      const { routinesCall, queries } = call(action, { client: owner.client });
      expect(await executeRoutines(routinesCall)).toEqual({ ok: true, result });
      expect(owner.sent).toEqual([
        {
          ...{ decisionId: DECISION, requestId: REQUEST, taskId: TASK },
          ...{ userId: USER, agentId: AGENT, toolRef: `routines@1:${action}` },
          arguments: routinesCall.input,
        },
      ]);
      expect(queries).toEqual([]);
    },
  );

  it("returns the owner's tool error unchanged", async () => {
    const owner = fakeOwner(() => Promise.resolve(NOT_FOUND));
    const { routinesCall } = call('delete', { client: owner.client });
    expect(await executeRoutines(routinesCall)).toEqual(NOT_FOUND);
  });

  it.each([
    ['a timeout', new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
    ['a network error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })],
  ])('turns %s into the routines_failed tool error and logs why', async (_name, err) => {
    const owner = fakeOwner(() => Promise.reject(err));
    const { routinesCall, warn } = call('pause', { client: owner.client });
    expect(await executeRoutines(routinesCall)).toEqual({ ok: false, text: ROUTINES_FAILED_TEXT });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'pause', agentId: AGENT, reason: err.name }),
      'routines.failed',
    );
  });

  it('fails without asking the owner when the ALLOW carried no decision id', async () => {
    const owner = fakeOwner(() => Promise.resolve({ ok: true, result: {} }));
    const { routinesCall, warn } = call('update', { client: owner.client, decisionId: '' });
    expect(await executeRoutines(routinesCall)).toEqual({ ok: false, text: ROUTINES_FAILED_TEXT });
    expect(owner.sent).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'no_decision_id' }),
      'routines.failed',
    );
  });

  it('says routines_not_configured without a platform-api client', async () => {
    const { routinesCall } = call('create');
    expect(await executeRoutines(routinesCall)).toEqual({
      ok: false,
      text: ROUTINES_NOT_CONFIGURED_TEXT,
    });
  });

  it('refuses create and resume in an unattended run before asking the owner', async () => {
    const owner = fakeOwner(() => Promise.resolve({ ok: true, result: {} }));
    const refused = { ok: false, text: ROUTINES_UNATTENDED_TEXT };
    for (const action of ['create', 'resume']) {
      const { routinesCall } = call(action, { client: owner.client, unattended: true });
      expect(await executeRoutines(routinesCall)).toEqual(refused);
    }
    expect(owner.sent).toEqual([]);
    const { routinesCall } = call('pause', { client: owner.client, unattended: true });
    expect(await executeRoutines(routinesCall)).toEqual({ ok: true, result: {} });
  });

  it('rejects an unknown action without asking the owner', async () => {
    const owner = fakeOwner(() => Promise.resolve({ ok: true, result: {} }));
    const { routinesCall } = call('rename', { client: owner.client });
    expect(await executeRoutines(routinesCall)).toEqual({
      ok: false,
      text: 'invalid: unknown routines action',
    });
    expect(owner.sent).toEqual([]);
  });
});

describe('createRoutinesClient', () => {
  const FIXTURES = '../../../../packages/service-kit/src/__fixtures__/';
  const fx = (name: string): Buffer => readFileSync(new URL(`${FIXTURES}${name}`, import.meta.url));
  const HTTP_OK = 200;
  const HTTP_CONFLICT = 409;
  /** One byte over the client's response cap (1 MiB). */
  const OVERSIZED_BYTES = 1024 * 1024 + 1;
  const tls = { cert: fx('test-allowed.crt'), key: fx('test-allowed.key'), ca: fx('test-ca.crt') };
  const request: RoutineActionRequest = {
    ...{ decisionId: DECISION, requestId: REQUEST, taskId: TASK },
    ...{ userId: USER, agentId: AGENT, toolRef: 'routines@1:pause' },
    arguments: { routine_id: ROUTINE_ID },
  };

  /** What the server saw of the last request. */
  interface Seen {
    method?: string | undefined;
    url?: string | undefined;
    contentType?: string | undefined;
    peerCn?: unknown;
    body: string;
  }
  let respond: (res: ServerResponse) => void = () => undefined;
  let seen: Seen[] = [];
  const server = createServer(
    {
      ...{ cert: fx('test-server.crt'), key: fx('test-server.key'), ca: fx('test-ca.crt') },
      ...{ requestCert: true, rejectUnauthorized: true },
    },
    (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const peer = (req.socket as TLSSocket).getPeerCertificate();
        seen.push({
          ...{ method: req.method, url: req.url, contentType: req.headers['content-type'] },
          ...{ peerCn: peer.subject?.CN, body: Buffer.concat(chunks).toString('utf8') },
        });
        respond(res);
      });
    },
  );
  let url = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `https://localhost:${String((server.address() as AddressInfo).port)}`;
  });
  afterEach(() => {
    seen = [];
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const answer = (status: number, body: string) => (res: ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(body);
  };

  it('refuses a URL that is not https', () => {
    expect(() => createRoutinesClient({ url: 'http://platform-api:4001', tls })).toThrow(TypeError);
  });

  it('posts the request as JSON over mTLS and returns the answer on any status', async () => {
    const client = createRoutinesClient({ url, tls });
    respond = answer(HTTP_OK, JSON.stringify({ ok: true, result: { paused: true } }));
    expect(await client.executeAction(request)).toEqual({ ok: true, result: { paused: true } });
    respond = answer(HTTP_CONFLICT, JSON.stringify(NOT_FOUND));
    expect(await client.executeAction(request)).toEqual(NOT_FOUND);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({
      ...{ method: 'POST', url: ROUTINE_ACTION_PATH, contentType: 'application/json' },
      body: JSON.stringify(request),
    });
    expect(seen[0]?.peerCn).toBeDefined();
  });

  it('rejects a request outside the schema before sending it', async () => {
    const client = createRoutinesClient({ url, tls });
    const bad = { ...request, toolRef: 'routines@1:list' };
    await expect(client.executeAction(bad)).rejects.toThrow();
    expect(seen).toEqual([]);
  });

  it('rejects an answer that is not a valid routine action response', async () => {
    const client = createRoutinesClient({ url, tls });
    respond = answer(HTTP_OK, JSON.stringify({ ok: 'yes' }));
    await expect(client.executeAction(request)).rejects.toThrow();
    respond = answer(HTTP_OK, 'not json');
    await expect(client.executeAction(request)).rejects.toThrow();
  });

  it('rejects an answer over 1 MiB', async () => {
    const client = createRoutinesClient({ url, tls });
    respond = answer(HTTP_OK, 'x'.repeat(OVERSIZED_BYTES));
    await expect(client.executeAction(request)).rejects.toThrow('routines API response too large');
  });

  it('aborts the request at its deadline (default or configured)', async () => {
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() =>
        AbortSignal.abort(new DOMException('The operation timed out', 'TimeoutError')),
      );
    const customMs = ROUTINES_API_TIMEOUT_MS / 2;
    await expect(createRoutinesClient({ url, tls }).executeAction(request)).rejects.toThrow();
    const custom = createRoutinesClient({ url, tls, timeoutMs: customMs });
    await expect(custom.executeAction(request)).rejects.toThrow();
    expect(timeout.mock.calls).toEqual([[ROUTINES_API_TIMEOUT_MS], [customMs]]);
  });
});

describe('executeRoutines list view', () => {
  const row = (delivery: string, delivery_room_id: string | null) => ({
    ...{ id: ROUTINE_ID, agent_id: AGENT, name: 'Digest', kind: 'schedule', cron: null },
    ...{ timezone: 'UTC', event_filter: null, prompt: 'summarise', enabled: false },
    ...{ delivery, delivery_room_id, version: 1 },
    ...{ created_at: new Date(0), updated_at: new Date(0) },
  });

  it('shows delivery, and the room id only for room delivery', async () => {
    const rows = [row('room', 'room1'), row('runs', null)];
    const { pool } = fakePool({ rows });
    const { routinesCall } = call('list', { pool, input: {} });
    const out = await executeRoutines(routinesCall);
    expect(out).toMatchObject({
      ok: true,
      result: {
        routines: [{ delivery: 'room', room_id: 'room1' }, { delivery: 'runs' }],
      },
    });
    const listed = (out as { result: { routines: Record<string, unknown>[] } }).result.routines;
    expect(listed[1]).not.toHaveProperty('room_id');
  });
});

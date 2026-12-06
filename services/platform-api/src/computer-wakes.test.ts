import { createServer } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { Computer } from '@magnet/guard-proto';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MAX_LISTED_WAKES, dispatchComputerWakes } from './computer-wakes.js';

const USER = ulid();
const AGENT = ulid();
const WAKE = ulid();
const HTTP_NOT_FOUND = 404;

const runtimeWake = {
  id: WAKE,
  agentId: AGENT,
  kind: 'program',
  programName: 'make',
  note: '<b>build</b>',
  deadlineAt: 1_700_000_600n,
  createdAt: 1_700_000_000n,
};

let listWakes: () => Promise<unknown>;
let cancelWake: () => Promise<unknown>;
let vmsAvailable: boolean | undefined;
let requests: { rpc: string; req: Record<string, unknown> }[];
let stopServer: () => Promise<void>;
let base: string;

beforeAll(async () => {
  const server = createServer((req, res) => {
    const deps = {
      computerVmsAvailable: vmsAvailable,
      computer: {
        listWakes: (r: Record<string, unknown>) => {
          requests.push({ rpc: 'list', req: r });
          return listWakes();
        },
        cancelWake: (r: Record<string, unknown>) => {
          requests.push({ rpc: 'cancel', req: r });
          return cancelWake();
        },
      } as unknown as Client<typeof Computer>,
    };
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const handled = dispatchComputerWakes(deps, USER, req, path, res);
    if (handled === null) res.writeHead(HTTP_NOT_FOUND).end();
  });
  const listening = await listenEphemeral(server);
  base = listening.url;
  stopServer = listening.close;
});

afterAll(() => stopServer());

beforeEach(() => {
  vmsAvailable = undefined;
  requests = [];
  listWakes = () => Promise.resolve({ wakes: [runtimeWake] });
  cancelWake = () => Promise.resolve({});
});

const call = (method: string, path: string, body?: unknown) =>
  fetch(`${base}${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
const reject = (c: Code, msg: string) => () => Promise.reject(new ConnectError(msg, c));

describe('GET /v1/computer/wakes', () => {
  it('lists the caller’s pending wakes as snake_case, note as plain text', async () => {
    const res = await call('GET', '/v1/computer/wakes');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      wakes: [
        {
          id: WAKE,
          agent_id: AGENT,
          kind: 'program',
          program_name: 'make',
          note: '<b>build</b>',
          deadline_at: 1_700_000_600,
          created_at: 1_700_000_000,
          hold: null,
        },
      ],
    });
    expect(requests).toEqual([{ rpc: 'list', req: { userId: USER, agentId: '' } }]);
  });

  it('passes the hold on a due wake as snake_case numbers, null when there is none', async () => {
    const hold = {
      taskId: 'T1',
      taskStatus: 'running',
      taskSince: 1_700_000_100n,
      heldSecs: 90n,
      stale: true,
    };
    listWakes = () => Promise.resolve({ wakes: [{ ...runtimeWake, hold }, runtimeWake] });
    const body = (await (await call('GET', '/v1/computer/wakes')).json()) as {
      wakes: { hold: unknown }[];
    };
    expect(body.wakes.map((w) => w.hold)).toEqual([
      {
        task_id: 'T1',
        task_status: 'running',
        task_since: 1_700_000_100,
        held_secs: 90,
        stale: true,
      },
      null,
    ]);
  });

  it('scopes to the session user, never a user id from the query', async () => {
    await call('GET', `/v1/computer/wakes?user_id=${ulid()}&agent_id=${AGENT}`);
    expect(requests).toEqual([{ rpc: 'list', req: { userId: USER, agentId: AGENT } }]);
  });

  it('refuses an agent filter that is not an agent id without calling the runtime', async () => {
    const res = await call('GET', '/v1/computer/wakes?agent_id=nope');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_id' });
    expect(requests).toEqual([]);
  });

  it(`returns at most ${MAX_LISTED_WAKES} wakes`, async () => {
    const many = Array.from({ length: MAX_LISTED_WAKES + 1 }, () => runtimeWake);
    listWakes = () => Promise.resolve({ wakes: many });
    const body = (await (await call('GET', '/v1/computer/wakes')).json()) as { wakes: unknown[] };
    expect(body.wakes).toHaveLength(MAX_LISTED_WAKES);
  });

  it('answers retryable 503 when the runtime is unreachable', async () => {
    listWakes = reject(Code.Unavailable, 'down');
    const res = await call('GET', '/v1/computer/wakes');
    expect([res.status, res.headers.get('retry-after')]).toEqual([503, '5']);
  });

  it('answers 503 without calling the runtime when no VM driver is deployed', async () => {
    vmsAvailable = false;
    expect((await call('GET', '/v1/computer/wakes')).status).toBe(503);
    expect(requests).toEqual([]);
  });
});

describe('POST /v1/computer/wakes/:id/cancel', () => {
  const cancelPath = `/v1/computer/wakes/${WAKE}/cancel`;

  it('cancels the wake for the session user and answers 204', async () => {
    const res = await call('POST', cancelPath, { user_id: ulid() });
    expect(res.status).toBe(204);
    expect(requests).toEqual([{ rpc: 'cancel', req: { userId: USER, wakeId: WAKE } }]);
  });

  it('answers 404 wake_not_found for another user’s or a finished wake', async () => {
    cancelWake = reject(Code.NotFound, 'wake_not_found');
    const res = await call('POST', cancelPath);
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(await res.json()).toMatchObject({ code: 'wake_not_found' });
  });

  it('refuses a wake id that is not a ULID without calling the runtime', async () => {
    const res = await call('POST', '/v1/computer/wakes/nope/cancel');
    expect(res.status).toBe(400);
    expect(requests).toEqual([]);
  });

  it('maps other runtime errors to 502', async () => {
    cancelWake = reject(Code.Internal, 'x');
    expect((await call('POST', cancelPath)).status).toBe(502);
  });

  it('is not routed for other methods', async () => {
    expect((await call('GET', cancelPath)).status).toBe(HTTP_NOT_FOUND);
    expect((await call('DELETE', '/v1/computer/wakes')).status).toBe(HTTP_NOT_FOUND);
  });
});

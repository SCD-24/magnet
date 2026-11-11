import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  AnswerPackageOfferResult,
  COMPUTER_RESTART_REFUSALS,
  ComputerPackages,
  ComputerRestarted,
  PackageSettings,
  SharedComputerStatus,
} from '@magnet/api-contract';
import { VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const USER_A = ulid();
const USER_B = ulid();
const AGENT_1 = ulid();
const AGENT_2 = ulid();
const GONE = ulid();
const OFFER = ulid();
const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;

/** The registry's agents: id -> handle and name; any other id is NOT_FOUND. */
const KNOWN: Record<string, { handle: string; name: string }> = {
  [AGENT_1]: { handle: 'ada', name: 'Ada' },
  [AGENT_2]: { handle: 'bob', name: 'Bob' },
};

let calls: [string, Record<string, unknown>][];
let rpc: (name: string, req: Record<string, unknown>) => Promise<unknown>;
let server: HttpServer;
let base = '';

const record = (name: string) => (r: Record<string, unknown>) => {
  calls.push([name, r]);
  return rpc(name, r);
};

const agents = {
  getAgent: (r: { agentId: string } & Record<string, unknown>) => {
    calls.push(['getAgent', r]);
    const known = KNOWN[r.agentId];
    if (known === undefined) return Promise.reject(new ConnectError('gone', Code.NotFound));
    return Promise.resolve({ id: r.agentId, ...known, status: 'active' });
  },
} as unknown as Client<typeof Agents>;

const computer = {
  getSharedComputer: record('getSharedComputer'),
  restartSharedComputer: record('restartSharedComputer'),
  listSharedPackages: record('listSharedPackages'),
  answerSharedOffer: record('answerSharedOffer'),
  forgetPackage: record('forgetPackage'),
  setPackageSettings: record('setPackageSettings'),
} as unknown as Client<typeof Computer>;

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A, b: USER_B }),
      agents,
      computer,
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  calls = [];
  rpc = () => Promise.resolve({});
});

const send = (method: string, path: string, body?: unknown, who: string | null = 'a') =>
  fetch(`${base}${path}`, {
    method,
    headers: who === null ? {} : { authorization: `Bearer good-${who}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const codeOf = async (res: Response) => ((await res.json()) as { code: string }).code;
const rpcCalls = () => calls.filter(([name]) => name !== 'getAgent');

const SHARED = {
  exists: true,
  vmId: 'vm-shared',
  state: VmState.RUNNING,
  version: 4,
  agentIds: [AGENT_1, GONE],
  programsRunning: true,
  rootAgentIds: [AGENT_2],
};

describe('GET /v1/computer', () => {
  it("maps the runtime's agent ids to handle and name and drops an unknown one", async () => {
    rpc = () => Promise.resolve(SHARED);
    const res = await send('GET', '/v1/computer');
    expect(res.status).toBe(HTTP_OK);
    expect(SharedComputerStatus.parse(await res.json())).toEqual({
      ...{ exists: true, vm_id: 'vm-shared', state: 'RUNNING', version: 4 },
      agents: [{ id: AGENT_1, handle: 'ada', name: 'Ada' }],
      programs_running: true,
      root_agents: [{ id: AGENT_2, handle: 'bob', name: 'Bob' }],
    });
    expect(rpcCalls()).toEqual([['getSharedComputer', { userId: USER_A }]]);
    const looked = calls.filter(([name]) => name === 'getAgent').map(([, r]) => r['userId']);
    expect(looked).toEqual([USER_A, USER_A, USER_A]);
  });

  it('passes exists false through with empty fields', async () => {
    rpc = () =>
      Promise.resolve({
        ...{ exists: false, vmId: '', state: VmState.UNSPECIFIED, version: 0 },
        ...{ agentIds: [], programsRunning: false, rootAgentIds: [] },
      });
    const res = await send('GET', '/v1/computer', undefined, 'b');
    expect(SharedComputerStatus.parse(await res.json())).toEqual({
      ...{ exists: false, vm_id: '', state: 'UNSPECIFIED', version: 0 },
      ...{ agents: [], programs_running: false, root_agents: [] },
    });
    expect(rpcCalls()).toEqual([['getSharedComputer', { userId: USER_B }]]);
  });
});

describe('POST /v1/computer/restart', () => {
  const restart = (body?: unknown) => send('POST', '/v1/computer/restart', body);

  it('sends the caller, the confirmation and reset_system_disk as fresh_system_disk', async () => {
    rpc = () => Promise.resolve({ vmId: 'vm-shared', state: VmState.STARTING, version: 5 });
    const res = await restart({ confirm_stop_programs: true, reset_system_disk: true });
    expect(res.status).toBe(HTTP_OK);
    expect(ComputerRestarted.parse(await res.json())).toEqual({
      ...{ vm_id: 'vm-shared', state: 'STARTING', version: 5 },
    });
    expect(rpcCalls()).toEqual([
      [
        'restartSharedComputer',
        { userId: USER_A, confirmStopPrograms: true, freshSystemDisk: true },
      ],
    ]);
  });

  it('sends false for both flags when the body leaves them out', async () => {
    rpc = () => Promise.resolve({ vmId: 'vm-shared', state: VmState.STARTING, version: 5 });
    await restart({});
    await restart();
    const flags = rpcCalls().map(([, r]) => [r['confirmStopPrograms'], r['freshSystemDisk']]);
    expect(flags).toEqual([
      [false, false],
      [false, false],
    ]);
  });

  it('refuses an unknown body key or a non-boolean flag with 400', async () => {
    for (const body of [{ user_id: USER_B }, { reset_system_disk: 'yes' }]) {
      const res = await restart(body);
      expect([res.status, await codeOf(res)]).toEqual([HTTP_BAD_REQUEST, 'invalid_request']);
    }
    expect(rpcCalls()).toEqual([]);
  });

  it.each(COMPUTER_RESTART_REFUSALS.filter((c) => c !== 'restart_conflict'))(
    'maps the runtime refusal %s to 409',
    async (refusal) => {
      rpc = () => Promise.reject(new ConnectError(refusal, Code.FailedPrecondition));
      const res = await restart({ confirm_stop_programs: false });
      expect([res.status, await codeOf(res)]).toEqual([HTTP_CONFLICT, refusal]);
    },
  );

  it('maps ABORTED to 409 restart_conflict and vm_not_found to 404', async () => {
    rpc = () => Promise.reject(new ConnectError('moved', Code.Aborted));
    const moved = await restart();
    expect([moved.status, await codeOf(moved)]).toEqual([HTTP_CONFLICT, 'restart_conflict']);
    rpc = () => Promise.reject(new ConnectError('vm_not_found', Code.NotFound));
    const gone = await restart();
    expect([gone.status, await codeOf(gone)]).toEqual([HTTP_NOT_FOUND, 'vm_not_found']);
  });
});

describe('shared computer packages', () => {
  it('GET lists the shared computer packages for the caller', async () => {
    rpc = () => Promise.resolve({ approved: [], shared: true, autoReinstall: true });
    const res = await send('GET', '/v1/computer/packages');
    expect(res.status).toBe(HTTP_OK);
    expect(ComputerPackages.parse(await res.json())).toEqual({
      ...{ approved: [], offer: null, shared: true, autoReinstall: true },
    });
    expect(rpcCalls()).toEqual([['listSharedPackages', { userId: USER_A }]]);
  });

  it('POST answers an offer of the shared computer for the caller', async () => {
    rpc = () => Promise.resolve({ status: 'installing' });
    const body = { reinstall: ['htop'], forget: [] };
    const res = await send('POST', `/v1/computer/packages/offers/${OFFER}`, body);
    expect(res.status).toBe(HTTP_ACCEPTED);
    expect(AnswerPackageOfferResult.parse(await res.json())).toEqual({ status: 'installing' });
    expect(rpcCalls()).toEqual([
      ['answerSharedOffer', { userId: USER_A, offerId: OFFER, reinstall: ['htop'], forget: [] }],
    ]);
  });

  it('POST maps a stale offer to 409 offer_not_pending', async () => {
    rpc = () => Promise.reject(new ConnectError('offer_not_pending', Code.FailedPrecondition));
    const res = await send('POST', `/v1/computer/packages/offers/${OFFER}`, {
      ...{ reinstall: [], forget: [] },
    });
    expect([res.status, await codeOf(res)]).toEqual([HTTP_CONFLICT, 'offer_not_pending']);
  });

  it('DELETE forgets a package for the caller', async () => {
    const res = await send('DELETE', '/v1/computer/packages/libstdc%2B%2B6');
    expect(res.status).toBe(HTTP_NO_CONTENT);
    expect(rpcCalls()).toEqual([['forgetPackage', { userId: USER_A, name: 'libstdc++6' }]]);
  });

  it('PUT package-settings saves the switch for the caller', async () => {
    rpc = () => Promise.resolve({ autoReinstall: false });
    const res = await send('PUT', '/v1/computer/package-settings', { autoReinstall: false });
    expect(res.status).toBe(HTTP_OK);
    expect(PackageSettings.parse(await res.json())).toEqual({ autoReinstall: false });
    expect(rpcCalls()).toEqual([['setPackageSettings', { userId: USER_A, autoReinstall: false }]]);
  });
});

describe('authentication', () => {
  it('refuses every shared computer route without a bearer token and calls nothing', async () => {
    const results = await Promise.all([
      send('GET', '/v1/computer', undefined, null),
      send('POST', '/v1/computer/restart', {}, null),
      send('GET', '/v1/computer/packages', undefined, null),
      send('POST', `/v1/computer/packages/offers/${OFFER}`, { reinstall: [], forget: [] }, null),
      send('DELETE', '/v1/computer/packages/htop', undefined, null),
      send('PUT', '/v1/computer/package-settings', { autoReinstall: true }, null),
    ]);
    expect(results.map((r) => r.status)).toEqual(Array(results.length).fill(HTTP_UNAUTHORIZED));
    expect(calls).toEqual([]);
  });
});

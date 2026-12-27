import { createServer } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { CallOptions, Client } from '@connectrpc/connect';
import { ComputerStatus } from '@magnet/api-contract';
import { ControlLock, DeleteOwnComputerReason, VmKind, VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDesktopStatus, handleComputer } from './computer.js';
import { OWN_COMPUTER_DELETE_TIMEOUT_MS, handleComputerOwnDelete } from './computer-own.js';

const USER = ulid();
const AGENT = ulid();
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;

const running = {
  vmId: 'vm1',
  kind: VmKind.SHARED,
  state: VmState.RUNNING,
  lock: ControlLock.AGENT,
  lockVersion: 3,
  etaSeconds: 9,
};
const neverStartedWithOwn = {
  vmId: '',
  kind: VmKind.SHARED,
  state: VmState.UNSPECIFIED,
  lock: ControlLock.AGENT,
  lockVersion: 0,
  etaSeconds: 60,
  ownComputer: { vmId: 'own1', state: VmState.RUNNING, lastActiveAt: 1_700_000_123n },
};

let getAgent: () => Promise<unknown>;
let getStatus: () => Promise<unknown>;
let deleteOwnComputer: () => Promise<unknown>;
let vmsAvailable: boolean | undefined;
let deleteRequests: Record<string, unknown>[] = [];
let deleteOptions: (CallOptions | undefined)[] = [];
let stopServer: () => Promise<void>;
let base: string;

beforeAll(async () => {
  const server = createServer((req, res) => {
    const deps = {
      agents: { getAgent: () => getAgent() } as unknown as Client<typeof Agents>,
      computerVmsAvailable: vmsAvailable,
      computerTicketSecret: 'secret',
      computer: {
        getStatus: () => getStatus(),
        getControl: () => Promise.resolve({ lock: ControlLock.AGENT, lockVersion: 3 }),
        deleteOwnComputer: (r: Record<string, unknown>, opts?: CallOptions) => {
          deleteRequests.push(r);
          deleteOptions.push(opts);
          return deleteOwnComputer();
        },
      } as unknown as Client<typeof Computer>,
    };
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (req.method === 'DELETE') void handleComputerOwnDelete(deps, USER, path, res);
    else void handleComputer(deps, USER, path, req.method, res);
  });
  const listening = await listenEphemeral(server);
  base = listening.url;
  stopServer = listening.close;
});

afterAll(() => stopServer());

const call = (method: string, path: string) => fetch(`${base}${path}`, { method });
const notFound = () => Promise.reject(new ConnectError('nope', Code.NotFound));

function reset(): void {
  vmsAvailable = undefined;
  deleteRequests = [];
  deleteOptions = [];
  getAgent = () => Promise.resolve({});
  getStatus = () => Promise.resolve(running);
  deleteOwnComputer = () => Promise.resolve({ vmId: 'own1', deleted: true });
}

describe('own computer', () => {
  const ownPath = `/v1/agents/${AGENT}/computer/own`;
  const code = (c: Code, msg: string) => () => Promise.reject(new ConnectError(msg, c));
  const retryAfter = async (res: Response) => [res.status, res.headers.get('retry-after')];

  it('GET reports the own computer when the runtime returns one, and omits it otherwise', async () => {
    reset();
    const none = ComputerStatus.parse(
      await (await call('GET', `/v1/agents/${AGENT}/computer`)).json(),
    );
    expect(none).not.toHaveProperty('own_computer');
    getStatus = () =>
      Promise.resolve({
        ...running,
        ownComputer: { vmId: 'own1', state: VmState.PAUSED, lastActiveAt: 1_700_000_123n },
      });
    const res = await call('GET', `/v1/agents/${AGENT}/computer`);
    expect(ComputerStatus.parse(await res.json()).own_computer).toEqual({
      state: 'asleep',
      last_active_at: 1_700_000_123,
    });
  });

  it('GET reports an archived own computer as asleep', async () => {
    reset();
    getStatus = () =>
      Promise.resolve({
        ...running,
        ownComputer: { vmId: 'own1', state: VmState.ARCHIVED, lastActiveAt: 1_700_000_123n },
      });
    const res = await call('GET', `/v1/agents/${AGENT}/computer`);
    expect(ComputerStatus.parse(await res.json()).own_computer?.state).toBe('asleep');
  });

  it('GET reports a never-started placement as asleep, with the own computer', async () => {
    reset();
    getStatus = () => Promise.resolve(neverStartedWithOwn);
    const res = await call('GET', `/v1/agents/${AGENT}/computer`);
    expect(ComputerStatus.parse(await res.json())).toEqual({
      state: 'asleep',
      eta_seconds: 0,
      lock_version: 0,
      own_computer: { state: 'running', last_active_at: 1_700_000_123 },
    });
  });

  it('getDesktopStatus still answers NotFound for a placement without a VM', async () => {
    const computer = {
      getStatus: () => Promise.resolve(neverStartedWithOwn),
      getControl: () => Promise.resolve({ lock: ControlLock.AGENT, lockVersion: 0 }),
    } as unknown as Client<typeof Computer>;
    const err = await getDesktopStatus(computer, USER, AGENT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectError);
    expect((err as ConnectError).code).toBe(Code.NotFound);
  });

  it('DELETE waits past the runtime bound of a destroy (3 claim timeouts of 300 s)', async () => {
    reset();
    await call('DELETE', ownPath);
    expect(deleteOptions).toEqual([{ timeoutMs: OWN_COMPUTER_DELETE_TIMEOUT_MS }]);
    expect(OWN_COMPUTER_DELETE_TIMEOUT_MS).toBeGreaterThan(3 * 300 * 1000);
  });

  it('DELETE answers 204 and asks the runtime with reason UNUSED for the caller and agent', async () => {
    reset();
    const res = await call('DELETE', ownPath);
    expect([res.status, await res.text()]).toEqual([204, '']);
    expect(deleteRequests).toEqual([
      { userId: USER, agentId: AGENT, reason: DeleteOwnComputerReason.UNUSED },
    ]);
  });

  it('DELETE answers 204 when there was no own computer', async () => {
    reset();
    deleteOwnComputer = () => Promise.resolve({ vmId: '', deleted: false });
    expect((await call('DELETE', ownPath)).status).toBe(204);
  });

  it('DELETE answers 409 while the computer is in use', async () => {
    reset();
    deleteOwnComputer = code(Code.FailedPrecondition, 'own_computer_in_use');
    const res = await call('DELETE', ownPath);
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'own_computer_in_use' });
  });

  it.each(['vm_busy', 'cold_tier_unavailable'])('DELETE answers retryable 503 on %s', async (m) => {
    reset();
    deleteOwnComputer = code(Code.Unavailable, m);
    const res = await call('DELETE', ownPath);
    expect(await retryAfter(res)).toEqual([HTTP_UNAVAILABLE, '5']);
    expect(await res.json()).toMatchObject({ code: 'computer_unavailable' });
  });

  it('DELETE answers retryable 503 when the runtime is unreachable', async () => {
    reset();
    deleteOwnComputer = code(Code.DeadlineExceeded, 'timeout');
    expect(await retryAfter(await call('DELETE', ownPath))).toEqual([HTTP_UNAVAILABLE, '5']);
  });

  it('DELETE maps other errors to 502', async () => {
    reset();
    deleteOwnComputer = code(Code.Internal, 'x');
    expect((await call('DELETE', ownPath)).status).toBe(HTTP_BAD_GATEWAY);
  });

  it('DELETE answers 404 to a non-owner without calling the runtime', async () => {
    reset();
    getAgent = notFound;
    expect((await call('DELETE', ownPath)).status).toBe(HTTP_NOT_FOUND);
    expect(deleteRequests).toEqual([]);
  });

  it('DELETE answers 503 without calling the runtime when no VM driver is deployed', async () => {
    reset();
    vmsAvailable = false;
    expect((await call('DELETE', ownPath)).status).toBe(HTTP_UNAVAILABLE);
    expect(deleteRequests).toEqual([]);
    reset();
  });
});

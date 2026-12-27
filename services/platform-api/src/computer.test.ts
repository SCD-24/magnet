import { createServer } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { CallOptions, Client } from '@connectrpc/connect';
import { ComputerStatus, ComputerViewTicket } from '@magnet/api-contract';
import { ControlLock, VmKind, VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  handleComputer,
  isComputerRoute,
  signTicket,
  toViewStatus,
  verifyTicket,
} from './computer.js';
import type { ComputerDeps } from './computer.js';

const SECRET = 'test-secret';
const USER = ulid();
const AGENT = ulid();
const NOW_MS = 1_700_000_000_000;
const NOW_S = NOW_MS / 1000;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const TTL = 60;
const WAKE_BUDGET_MS = 120_000;

const claims = { u: USER, a: AGENT, vm: 'vm1', n: 'nonce', exp: NOW_S + TTL };

interface Fakes {
  getAgent: () => Promise<unknown>;
  getStatus: () => Promise<unknown>;
  ensureRunning: (opts?: CallOptions) => Promise<unknown>;
}

let requests: Record<string, unknown>[] = [];
let statusOptions: (CallOptions | undefined)[] = [];

let fakes: Fakes;
let clock = NOW_MS;
let configured = true;
let vmsAvailable: boolean | undefined;
let stopServer: () => Promise<void>;
let base: string;

const running = {
  vmId: 'vm1',
  kind: VmKind.SHARED,
  state: VmState.RUNNING,
  lock: ControlLock.AGENT,
  lockVersion: 3,
  etaSeconds: 9,
};

beforeAll(async () => {
  const server = createServer((req, res) => {
    const deps: ComputerDeps = {
      agents: { getAgent: () => fakes.getAgent() } as unknown as Client<typeof Agents>,
      now: () => clock,
      sleep: (ms: number) => {
        clock += ms;
        return Promise.resolve();
      },
      computerVmsAvailable: vmsAvailable,
      ...(configured
        ? {
            computer: {
              getStatus: (req: Record<string, unknown>, opts?: CallOptions) => {
                requests.push(req);
                statusOptions.push(opts);
                return fakes.getStatus();
              },
              getControl: () => Promise.resolve({ lock: ControlLock.AGENT, lockVersion: 3 }),
              ensureRunning: (req: Record<string, unknown>, opts?: CallOptions) => {
                requests.push(req);
                return fakes.ensureRunning(opts);
              },
            } as unknown as Client<typeof Computer>,
            computerTicketSecret: SECRET,
          }
        : {}),
    };
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    void handleComputer(deps, USER, path, req.method, res);
  });
  const listening = await listenEphemeral(server);
  base = listening.url;
  stopServer = listening.close;
});

afterAll(() => stopServer());

const call = (method: string, path: string) => fetch(`${base}${path}`, { method });
const notFound = () => Promise.reject(new ConnectError('nope', Code.NotFound));

function reset(): void {
  configured = true;
  vmsAvailable = undefined;
  requests = [];
  statusOptions = [];
  clock = NOW_MS;
  fakes = {
    getAgent: () => Promise.resolve({}),
    getStatus: () => Promise.resolve(running),
    ensureRunning: () => Promise.resolve({ vmId: 'vm1', state: VmState.RUNNING }),
  };
}

describe('ticket', () => {
  it('verifies a signed ticket', () => {
    expect(verifyTicket(SECRET, signTicket(SECRET, claims), NOW_S)).toEqual(claims);
  });

  it('rejects a wrong key, tampering, garbage and expiry', () => {
    const t = signTicket(SECRET, claims);
    expect(verifyTicket('other', t, NOW_S)).toBe('invalid');
    const [body = '', mac = ''] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ ...claims, u: 'x' })).toString('base64url');
    expect(verifyTicket(SECRET, `${forged}.${mac}`, NOW_S)).toBe('invalid');
    expect(verifyTicket(SECRET, `${body}.`, NOW_S)).toBe('invalid');
    expect(verifyTicket(SECRET, 'garbage', NOW_S)).toBe('invalid');
    expect(verifyTicket(SECRET, t, claims.exp)).toBe('expired');
  });
});

describe('toViewStatus', () => {
  const of = (state: VmState, lock = ControlLock.AGENT) =>
    toViewStatus({ state, lock, lockVersion: 1, etaSeconds: 5 });

  it('maps VM state and lock to the viewer state', () => {
    expect(of(VmState.STARTING).state).toBe('waking');
    expect(of(VmState.STARTING).eta_seconds).toBe(5);
    expect(of(VmState.RUNNING)).toMatchObject({ state: 'agent', eta_seconds: 0 });
    expect(of(VmState.RUNNING, ControlLock.USER).state).toBe('user');
    expect(of(VmState.PAUSED).state).toBe('asleep');
    expect(of(VmState.HIBERNATED).state).toBe('asleep');
    expect(of(VmState.ARCHIVED)).toMatchObject({ state: 'asleep', eta_seconds: 5 });
    expect(of(VmState.FAILED).state).toBe('offline');
  });
});

describe('VM placement', () => {
  it('names only the user and the agent; the runtime resolves the VM', async () => {
    reset();
    await call('GET', `/v1/agents/${AGENT}/computer`);
    await call('POST', `/v1/agents/${AGENT}/computer/view-ticket`);
    expect(requests).toEqual([
      { userId: USER, agentId: AGENT },
      { userId: USER, agentId: AGENT },
    ]);
  });

  it("binds the ticket to the agent's shared VM without ever asking for an isolated one", async () => {
    reset();
    fakes.getStatus = () => Promise.resolve({ ...running, vmId: 'shared-vm', kind: VmKind.SHARED });
    fakes.ensureRunning = () => Promise.resolve({ vmId: 'shared-vm', state: VmState.RUNNING });
    const res = await call('POST', `/v1/agents/${AGENT}/computer/view-ticket`);
    expect(res.status).toBe(HTTP_OK);
    const ticket = ComputerViewTicket.parse(await res.json());
    expect(verifyTicket(SECRET, ticket.ticket, NOW_S)).toMatchObject({
      u: USER,
      a: AGENT,
      vm: 'shared-vm',
    });
    for (const r of requests) {
      expect(r).toEqual({ userId: USER, agentId: AGENT });
      expect(JSON.stringify(r)).not.toMatch(/kind|ISOLATED/i);
    }
  });

  it("takes an isolated VM's lock from its own status", async () => {
    reset();
    fakes.getStatus = () =>
      Promise.resolve({ ...running, kind: VmKind.ISOLATED, lock: ControlLock.USER });
    const res = await call('GET', `/v1/agents/${AGENT}/computer`);
    expect(ComputerStatus.parse(await res.json()).state).toBe('user');
  });
});

describe('waking before the ticket', () => {
  const path = `/v1/agents/${AGENT}/computer/view-ticket`;
  const starting = { vmId: 'vm1', state: VmState.STARTING };
  const up = { vmId: 'vm1', state: VmState.RUNNING };

  it('counts the 60 s from after the VM is RUNNING', async () => {
    reset();
    const wokeAt = NOW_MS + 90_000;
    fakes.ensureRunning = () => Promise.resolve(clock >= wokeAt ? up : starting);
    const res = await call('POST', path);
    expect(res.status).toBe(HTTP_OK);
    const { ticket } = ComputerViewTicket.parse(await res.json());
    expect(verifyTicket(SECRET, ticket, NOW_S + 90)).toMatchObject({ exp: NOW_S + 90 + TTL });
  });

  it('answers 503 with Retry-After once the budget is spent', async () => {
    reset();
    fakes.ensureRunning = () => Promise.resolve(starting);
    const res = await call('POST', path);
    expect([res.status, res.headers.get('retry-after')]).toEqual([HTTP_UNAVAILABLE, '5']);
    expect(clock).toBe(NOW_MS + WAKE_BUDGET_MS);
  });

  it('retries a busy VM and then issues the ticket', async () => {
    reset();
    let calls = 0;
    fakes.ensureRunning = () => {
      calls += 1;
      if (calls === 1) return Promise.reject(new ConnectError('vm_busy', Code.Unavailable));
      return Promise.resolve(up);
    };
    expect((await call('POST', path)).status).toBe(HTTP_OK);
    expect(calls).toBe(2);
  });

  it('gives each EnsureRunning call a deadline within the budget', async () => {
    reset();
    const seen: (number | undefined)[] = [];
    fakes.ensureRunning = (opts) => {
      seen.push(opts?.timeoutMs);
      return Promise.resolve(seen.length > 1 ? up : starting);
    };
    await call('POST', path);
    expect(seen).toEqual([WAKE_BUDGET_MS, WAKE_BUDGET_MS - 1000]);
  });
});

describe('deadlines', () => {
  it('puts a deadline on the unary status reads', async () => {
    reset();
    await call('GET', `/v1/agents/${AGENT}/computer`);
    expect(statusOptions).toEqual([{ timeoutMs: 5000 }]);
  });
});

describe('routes', () => {
  it('recognises the computer routes', () => {
    expect(isComputerRoute('GET', `/v1/agents/${AGENT}/computer`)).toBe(true);
    expect(isComputerRoute('POST', `/v1/agents/${AGENT}/computer`)).toBe(false);
    expect(isComputerRoute('POST', `/v1/agents/${AGENT}/computer/view-ticket`)).toBe(true);
    expect(isComputerRoute('GET', `/v1/agents/${AGENT}/computer/view-ticket`)).toBe(false);
    expect(isComputerRoute('DELETE', `/v1/agents/${AGENT}/computer/own`)).toBe(true);
    expect(isComputerRoute('GET', `/v1/agents/${AGENT}/computer/own`)).toBe(false);
    expect(isComputerRoute('DELETE', `/v1/agents/${AGENT}/computer`)).toBe(false);
  });

  it('GET returns the status', async () => {
    reset();
    const res = await call('GET', `/v1/agents/${AGENT}/computer`);
    expect(res.status).toBe(HTTP_OK);
    expect(ComputerStatus.parse(await res.json())).toEqual({
      state: 'agent',
      eta_seconds: 0,
      lock_version: 3,
    });
  });

  it('GET reports a never-started desktop as asleep and an unreachable one as offline', async () => {
    reset();
    fakes.getStatus = notFound;
    expect(await (await call('GET', `/v1/agents/${AGENT}/computer`)).json()).toMatchObject({
      state: 'asleep',
    });
    fakes.getStatus = () => Promise.reject(new ConnectError('down', Code.Unavailable));
    expect(await (await call('GET', `/v1/agents/${AGENT}/computer`)).json()).toMatchObject({
      state: 'offline',
    });
  });

  it('POST issues a 60 s ticket bound to user, agent and VM', async () => {
    reset();
    const res = await call('POST', `/v1/agents/${AGENT}/computer/view-ticket`);
    expect(res.status).toBe(HTTP_OK);
    const body = ComputerViewTicket.parse(await res.json());
    expect(verifyTicket(SECRET, body.ticket, NOW_S)).toMatchObject({
      u: USER,
      a: AGENT,
      vm: 'vm1',
      exp: NOW_S + TTL,
    });
  });

  it("answers 404 for another user's agent without waking anything", async () => {
    reset();
    let woke = false;
    fakes.getAgent = notFound;
    fakes.ensureRunning = () => {
      woke = true;
      return Promise.resolve({ vmId: 'vm1', state: VmState.RUNNING });
    };
    const res = await call('POST', `/v1/agents/${AGENT}/computer/view-ticket`);
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(woke).toBe(false);
    expect((await call('GET', `/v1/agents/${AGENT}/computer`)).status).toBe(HTTP_NOT_FOUND);
  });

  it('maps wake failures and bad input', async () => {
    reset();
    const path = `/v1/agents/${AGENT}/computer/view-ticket`;
    fakes.ensureRunning = () => Promise.reject(new ConnectError('x', Code.FailedPrecondition));
    expect((await call('POST', path)).status).toBe(HTTP_CONFLICT);
    fakes.ensureRunning = () => Promise.reject(new ConnectError('x', Code.Unavailable));
    const down = await call('POST', path);
    expect([down.status, down.headers.get('retry-after')]).toEqual([HTTP_UNAVAILABLE, '5']);
    expect(await down.json()).toMatchObject({ code: 'computer_unavailable' });
    fakes.ensureRunning = () => Promise.reject(new ConnectError('x', Code.Internal));
    const broken = await call('POST', path);
    expect([broken.status, broken.headers.get('retry-after')]).toEqual([HTTP_BAD_GATEWAY, null]);
    expect(await broken.json()).toMatchObject({ code: 'computer_unavailable' });
    reset();
    fakes.getAgent = () => Promise.reject(new ConnectError('x', Code.Unavailable));
    const noRegistry = await call('POST', path);
    expect([noRegistry.status, noRegistry.headers.get('retry-after')]).toEqual([
      HTTP_UNAVAILABLE,
      '5',
    ]);
    expect(await noRegistry.json()).toMatchObject({ code: 'registry_unavailable' });
    fakes.getAgent = () => Promise.reject(new ConnectError('x', Code.Internal));
    expect((await call('POST', path)).status).toBe(HTTP_BAD_GATEWAY);
    expect((await call('GET', '/v1/agents/not-an-id/computer')).status).toBe(HTTP_BAD_REQUEST);
  });

  it('reports no available computer, without asking the runtime, when no VM driver is deployed', async () => {
    reset();
    vmsAvailable = false;
    const res = await call('GET', `/v1/agents/${AGENT}/computer`);
    expect(res.status).toBe(HTTP_OK);
    expect(ComputerStatus.parse(await res.json())).toEqual({
      state: 'offline',
      eta_seconds: 0,
      lock_version: 0,
      available: false,
    });
    const ticket = await call('POST', `/v1/agents/${AGENT}/computer/view-ticket`);
    expect(ticket.status).toBe(HTTP_UNAVAILABLE);
    expect(await ticket.json()).toMatchObject({ code: 'computer_unavailable' });
    expect(requests).toEqual([]);
    fakes.getAgent = notFound;
    expect((await call('GET', `/v1/agents/${AGENT}/computer`)).status).toBe(HTTP_NOT_FOUND);
    reset();
  });

  it('answers 503 when the runtime or secret is not configured', async () => {
    reset();
    configured = false;
    expect((await call('GET', `/v1/agents/${AGENT}/computer`)).status).toBe(HTTP_UNAVAILABLE);
    configured = true;
  });
});

import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ComputerControlResponse } from '@magnet/api-contract';
import { ControlLock, VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  handleComputerControl,
  isComputerControlRoute,
  toControlResponse,
} from './computer-control.js';
import { toViewStatus } from './computer.js';
import type { ComputerDeps } from './computer.js';

const USER = ulid();
const AGENT = ulid();
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const EXPIRES = 1_700_000_300;

interface Calls {
  acquire: unknown[];
  release: unknown[];
}

let calls: Calls;
let getAgent: () => Promise<unknown>;
let acquire: (r: unknown) => Promise<unknown>;
let release: (r: unknown) => Promise<unknown>;
let current: ControlLock;
let configured = true;
let server: Server;
let base: string;

const held = { agentId: AGENT, lock: ControlLock.USER, lockVersion: 4, expiresAt: BigInt(EXPIRES) };

function reset(): void {
  calls = { acquire: [], release: [] };
  getAgent = () => Promise.resolve({});
  acquire = (r) => {
    calls.acquire.push(r);
    return Promise.resolve(held);
  };
  release = (r) => {
    calls.release.push(r);
    return Promise.resolve({ ...held, lock: ControlLock.AGENT, lockVersion: 5, expiresAt: 0n });
  };
  current = ControlLock.USER;
  configured = true;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const deps: ComputerDeps = {
      agents: { getAgent: () => getAgent() } as unknown as Client<typeof Agents>,
      ...(configured
        ? {
            computer: {
              acquireControl: (r: unknown) => acquire(r),
              releaseControl: (r: unknown) => release(r),
              getControl: () => Promise.resolve({ ...held, lock: current }),
            } as unknown as Client<typeof Computer>,
          }
        : {}),
    };
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    void handleComputerControl(deps, USER, req, path, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

const post = (body: unknown, path = `/v1/agents/${AGENT}/computer/control`) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('POST /v1/agents/:id/computer/control', () => {
  it('only matches POST on the control path', () => {
    expect(isComputerControlRoute('POST', `/v1/agents/${AGENT}/computer/control`)).toBe(true);
    expect(isComputerControlRoute('GET', `/v1/agents/${AGENT}/computer/control`)).toBe(false);
    expect(isComputerControlRoute('POST', `/v1/agents/${AGENT}/computer`)).toBe(false);
  });

  it('take_over acquires the lock with the version the client saw', async () => {
    reset();
    const res = await post({ action: 'take_over', lock_version: 3 });
    expect(res.status).toBe(HTTP_OK);
    expect(ComputerControlResponse.parse(await res.json())).toEqual({
      lock: 'user',
      lock_version: 4,
      control_requested: false,
      expires_at: EXPIRES,
    });
    expect(calls.acquire).toEqual([{ userId: USER, agentId: AGENT, expectedVersion: 3 }]);
    expect(calls.release).toEqual([]);
  });

  it('hand_back releases the lock', async () => {
    reset();
    const res = await post({ action: 'hand_back', lock_version: 4 });
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toEqual({
      lock: 'agent',
      lock_version: 5,
      control_requested: false,
      expires_at: 0,
    });
    expect(calls.release).toEqual([{ userId: USER, agentId: AGENT, expectedVersion: 4 }]);
  });

  it('answers 409 lock_conflict with the current lock when the version is stale', async () => {
    reset();
    acquire = () => Promise.reject(new ConnectError('lock_conflict', Code.Aborted));
    current = ControlLock.REQUESTED;
    const res = await post({ action: 'take_over', lock_version: 1 });
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({
      code: 'lock_conflict',
      current: { lock: 'agent', control_requested: true, lock_version: 4 },
    });
  });

  it('answers 409 lock_state when the action does not apply', async () => {
    reset();
    release = () => Promise.reject(new ConnectError('x', Code.FailedPrecondition));
    const res = await post({ action: 'hand_back', lock_version: 1 });
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'lock_state' });
  });

  it("answers 404 for another user's agent and never touches the lock", async () => {
    reset();
    getAgent = () => Promise.reject(new ConnectError('nope', Code.NotFound));
    const res = await post({ action: 'take_over', lock_version: 0 });
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(calls.acquire).toEqual([]);
    acquire = () => Promise.reject(new ConnectError('agent_not_owned', Code.PermissionDenied));
    getAgent = () => Promise.resolve({});
    expect((await post({ action: 'take_over', lock_version: 0 })).status).toBe(HTTP_NOT_FOUND);
  });

  it('rejects malformed bodies and ids', async () => {
    reset();
    for (const body of [
      {},
      { action: 'steal', lock_version: 0 },
      { action: 'take_over' },
      { action: 'take_over', lock_version: -1 },
      { action: 'take_over', lock_version: 1.5 },
      'not json',
    ]) {
      expect((await post(body)).status).toBe(HTTP_BAD_REQUEST);
    }
    expect(
      (await post({ action: 'take_over', lock_version: 0 }, '/v1/agents/x/computer/control'))
        .status,
    ).toBe(HTTP_BAD_REQUEST);
    expect(calls.acquire).toEqual([]);
  });

  it('maps upstream failures and a missing runtime', async () => {
    reset();
    acquire = () => Promise.reject(new ConnectError('down', Code.Unavailable));
    const down = await post({ action: 'take_over', lock_version: 0 });
    expect([down.status, down.headers.get('retry-after')]).toEqual([HTTP_UNAVAILABLE, '5']);
    expect(await down.json()).toMatchObject({ code: 'computer_unavailable' });
    acquire = () => Promise.reject(new ConnectError('boom', Code.Internal));
    const broken = await post({ action: 'take_over', lock_version: 0 });
    expect([broken.status, broken.headers.get('retry-after')]).toEqual([HTTP_BAD_GATEWAY, null]);
    expect(await broken.json()).toMatchObject({ code: 'computer_unavailable' });
    reset();
    getAgent = () => Promise.reject(new ConnectError('down', Code.Unavailable));
    const noRegistry = await post({ action: 'take_over', lock_version: 0 });
    expect([noRegistry.status, noRegistry.headers.get('retry-after')]).toEqual([
      HTTP_UNAVAILABLE,
      '5',
    ]);
    expect(await noRegistry.json()).toMatchObject({ code: 'registry_unavailable' });
    getAgent = () => Promise.reject(new ConnectError('boom', Code.Internal));
    expect((await post({ action: 'take_over', lock_version: 0 })).status).toBe(HTTP_BAD_GATEWAY);
    reset();
    configured = false;
    expect((await post({ action: 'take_over', lock_version: 0 })).status).toBe(HTTP_UNAVAILABLE);
    configured = true;
  });
});

describe('lock mapping', () => {
  it('counts a handoff-pending lock as the user and a request as the agent asking', () => {
    const of = (lock: ControlLock) => toControlResponse({ ...held, lock });
    expect(of(ControlLock.HANDOFF_PENDING).lock).toBe('user');
    expect(of(ControlLock.REQUESTED)).toMatchObject({ lock: 'agent', control_requested: true });
    expect(of(ControlLock.AGENT)).toMatchObject({ lock: 'agent', control_requested: false });
  });

  it('shows the viewer the same states in the status', () => {
    const of = (lock: ControlLock) =>
      toViewStatus({ state: VmState.RUNNING, lock, lockVersion: 2, etaSeconds: 0 });
    expect(of(ControlLock.HANDOFF_PENDING).state).toBe('user');
    expect(of(ControlLock.REQUESTED)).toMatchObject({ state: 'agent', control_requested: true });
    expect(of(ControlLock.AGENT)).not.toHaveProperty('control_requested');
  });
});

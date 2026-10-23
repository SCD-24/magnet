import { createServer } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ComputerControlResponse } from '@magnet/api-contract';
import { ControlLock, VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import type { Logger } from '@magnet/service-kit';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  handleComputerControl,
  isComputerControlRoute,
  toControlResponse,
} from './computer-control.js';
import { toViewStatus } from './computer.js';
import type { LiveViewStore } from './computer-view-store.js';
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
  /** Runtime and grant calls in the order they happened. */
  order: string[];
}

let calls: Calls;
let getAgent: () => Promise<unknown>;
let acquire: (r: unknown) => Promise<unknown>;
let release: (r: unknown) => Promise<unknown>;
let current: ControlLock;
let configured = true;
let liveView: Partial<LiveViewStore> | undefined;
let claims: [string, string, string | undefined][];
let releases: [string, string][];
let warnings: Record<string, unknown>[];
let stopServer: () => Promise<void>;
let base: string;

const held = { agentId: AGENT, lock: ControlLock.USER, lockVersion: 4, expiresAt: BigInt(EXPIRES) };

function reset(): void {
  calls = { acquire: [], release: [], order: [] };
  getAgent = () => Promise.resolve({});
  acquire = (r) => {
    calls.acquire.push(r);
    calls.order.push('acquire');
    return Promise.resolve(held);
  };
  release = (r) => {
    calls.release.push(r);
    calls.order.push('release');
    return Promise.resolve({ ...held, lock: ControlLock.AGENT, lockVersion: 5, expiresAt: 0n });
  };
  current = ControlLock.USER;
  configured = true;
  claims = [];
  releases = [];
  warnings = [];
  liveView = {
    claimInput: (u, a, v) => {
      claims.push([u, a, v]);
      return Promise.resolve();
    },
    releaseInput: (u, a) => {
      releases.push([u, a]);
      return Promise.resolve();
    },
    openGrant: (u, a) => {
      calls.order.push(`openGrant:${u}:${a}`);
      return Promise.resolve();
    },
    endGrant: (u, a) => {
      calls.order.push(`endGrant:${u}:${a}`);
      return Promise.resolve();
    },
  };
}

beforeAll(async () => {
  const server = createServer((req, res) => {
    const deps: ComputerDeps = {
      agents: { getAgent: () => getAgent() } as unknown as Client<typeof Agents>,
      logger: {
        warn: (fields: Record<string, unknown>) => warnings.push(fields),
      } as unknown as Logger,
      ...(liveView === undefined ? {} : { liveView: liveView as LiveViewStore }),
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
  const listening = await listenEphemeral(server);
  base = listening.url;
  stopServer = listening.close;
});

afterAll(() => stopServer());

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

describe('control race between tabs of one user', () => {
  const VIEWER = ulid();

  it('records the tab that took over as the only input holder', async () => {
    reset();
    const res = await post({ action: 'take_over', lock_version: 3, viewer_id: VIEWER });
    expect(res.status).toBe(HTTP_OK);
    expect(claims).toEqual([[USER, AGENT, VIEWER]]);
    expect(releases).toEqual([]);
  });

  it('marks every tab as holding input when an older client names none', async () => {
    reset();
    await post({ action: 'take_over', lock_version: 3 });
    expect(claims).toEqual([[USER, AGENT, undefined]]);
  });

  it('clears the holder on hand back', async () => {
    reset();
    await post({ action: 'hand_back', lock_version: 4 });
    expect(releases).toEqual([[USER, AGENT]]);
    expect(claims).toEqual([]);
  });

  it('lets only one of two concurrent take overs claim input; the loser records nothing', async () => {
    reset();
    let won = false;
    acquire = (r) => {
      calls.acquire.push(r);
      if (won) return Promise.reject(new ConnectError('lock_conflict', Code.Aborted));
      won = true;
      return Promise.resolve(held);
    };
    const other = ulid();
    const [a, b] = await Promise.all([
      post({ action: 'take_over', lock_version: 3, viewer_id: VIEWER }),
      post({ action: 'take_over', lock_version: 3, viewer_id: other }),
    ]);
    expect([a.status, b.status].sort()).toEqual([HTTP_OK, HTTP_CONFLICT]);
    expect(claims).toHaveLength(1);
  });

  it('gives the lock back and ends the grant when recording the holder fails', async () => {
    reset();
    liveView = { ...liveView, claimInput: () => Promise.reject(new Error('db down')) };
    const res = await post({ action: 'take_over', lock_version: 3, viewer_id: VIEWER });
    expect(res.status).toBeGreaterThanOrEqual(HTTP_BAD_GATEWAY);
    expect(calls.release).toEqual([{ userId: USER, agentId: AGENT, expectedVersion: 4 }]);
    const grant = `${USER}:${AGENT}`;
    expect(calls.order).toEqual(['acquire', `openGrant:${grant}`, `endGrant:${grant}`, 'release']);
    reset();
    liveView = {
      ...liveView,
      claimInput: () => Promise.reject(new ConnectError('db down', Code.Unavailable)),
      endGrant: () => Promise.reject(new Error('db still down')),
    };
    const both = await post({ action: 'take_over', lock_version: 3, viewer_id: VIEWER });
    expect([both.status, both.headers.get('retry-after')]).toEqual([HTTP_UNAVAILABLE, '5']);
    expect(calls.release).toHaveLength(1);
    expect(warnings).toEqual([
      { event: 'computer_control.end_grant_failed', err: 'Error: db still down' },
    ]);
  });

  it('opens the take-over grant only after the runtime granted the lock', async () => {
    reset();
    expect((await post({ action: 'take_over', lock_version: 3, viewer_id: VIEWER })).status).toBe(
      HTTP_OK,
    );
    expect(calls.order).toEqual(['acquire', `openGrant:${USER}:${AGENT}`]);
    reset();
    acquire = (r) => {
      calls.order.push('acquire');
      return Promise.reject(new ConnectError(String(r), Code.Aborted));
    };
    expect((await post({ action: 'take_over', lock_version: 1 })).status).toBe(HTTP_CONFLICT);
    expect(calls.order).toEqual(['acquire']);
    expect(claims).toEqual([]);
  });

  it('gives the lock back and records no holder when opening the grant fails', async () => {
    reset();
    liveView = { ...liveView, openGrant: () => Promise.reject(new Error('db down')) };
    const res = await post({ action: 'take_over', lock_version: 3, viewer_id: VIEWER });
    expect(res.status).toBeGreaterThanOrEqual(HTTP_BAD_GATEWAY);
    expect(calls.release).toEqual([{ userId: USER, agentId: AGENT, expectedVersion: 4 }]);
    expect(claims).toEqual([]);
  });

  it('ends the grant before releasing the lock, even when the runtime refuses the hand back', async () => {
    reset();
    expect((await post({ action: 'hand_back', lock_version: 4 })).status).toBe(HTTP_OK);
    expect(calls.order).toEqual([`endGrant:${USER}:${AGENT}`, 'release']);
    for (const code of [Code.Unavailable, Code.Aborted, Code.FailedPrecondition]) {
      reset();
      release = () => {
        calls.order.push('release');
        return Promise.reject(new ConnectError('refused', code));
      };
      expect((await post({ action: 'hand_back', lock_version: 4 })).status).not.toBe(HTTP_OK);
      expect(calls.order).toEqual([`endGrant:${USER}:${AGENT}`, 'release']);
    }
  });

  it('fails a hand back with 503 and leaves the lock alone when ending the grant fails', async () => {
    reset();
    liveView = { ...liveView, endGrant: () => Promise.reject(new Error('db down')) };
    const res = await post({ action: 'hand_back', lock_version: 4 });
    expect([res.status, res.headers.get('retry-after')]).toEqual([HTTP_UNAVAILABLE, '5']);
    expect(await res.json()).toMatchObject({ code: 'computer_unavailable' });
    expect(calls.order).toEqual([]);
    expect(releases).toEqual([]);
  });

  it('rejects a malformed viewer_id', async () => {
    reset();
    expect((await post({ action: 'take_over', lock_version: 3, viewer_id: 'tab' })).status).toBe(
      HTTP_BAD_REQUEST,
    );
    expect(calls.acquire).toEqual([]);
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

import { createServer } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { Agents, Computer } from '@magnet/guard-proto';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { STEP_UP_ACR, STEP_UP_MAX_AGE_SECS } from './channels.js';
import type { ComputerDeps } from './computer.js';
import { handleComputerSettings } from './computer-settings.js';
import type { Caller } from './route-auth.js';

const USER = ulid();
const AGENT = ulid();
const PATH = `/v1/agents/${AGENT}/computer/settings`;
const NOW_SEC = 1_700_000_000;
const HTTP_OK = 200;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;

interface Row {
  isolated: boolean;
  sharedEnabled: boolean;
  rootEnabled: boolean;
  version: number;
}

let row: Row;
let caller: Pick<Caller, 'userId' | 'acr' | 'authTime'>;
let getError: ConnectError | undefined;
let calls: { rpc: string; req: Record<string, unknown> }[] = [];
let stopServer: () => Promise<void>;
let base: string;

/** A fake Computer Runtime holding one row, compare-and-set on the version. */
const computer = {
  getComputerSettings: (req: Record<string, unknown>) => {
    calls.push({ rpc: 'get', req });
    return getError
      ? Promise.reject(getError)
      : Promise.resolve({ ...row, programsRunning: false });
  },
  updateComputerSettings: (req: Record<string, unknown> & Row & { expectedVersion: number }) => {
    calls.push({ rpc: 'update', req });
    if (row.version !== req.expectedVersion) {
      return Promise.reject(new ConnectError('version_conflict', Code.Aborted));
    }
    const { isolated, sharedEnabled } = req;
    row = { isolated, sharedEnabled, rootEnabled: req.rootEnabled, version: row.version + 1 };
    return Promise.resolve({ ...row, programsRunning: false });
  },
} as unknown as Client<typeof Computer>;

beforeAll(async () => {
  const server = createServer((req, res) => {
    const deps: ComputerDeps = {
      agents: { getAgent: () => Promise.resolve({}) } as unknown as Client<typeof Agents>,
      computer,
      now: () => NOW_SEC * 1000,
    };
    void handleComputerSettings(deps, caller, PATH, req, res);
  });
  const listening = await listenEphemeral(server);
  base = listening.url;
  stopServer = listening.close;
});

afterAll(() => stopServer());

beforeEach(() => {
  row = { isolated: false, sharedEnabled: false, rootEnabled: false, version: 0 };
  caller = { userId: USER };
  getError = undefined;
  calls = [];
});

const put = (body: unknown) =>
  fetch(`${base}${PATH}`, { method: 'PUT', body: JSON.stringify(body) });
const BODY = { isolated: false, shared_enabled: false, expected_version: 0 };
const updates = () => calls.filter((c) => c.rpc === 'update');
const stepUpAgo = (secs: number) => ({ userId: USER, acr: STEP_UP_ACR, authTime: NOW_SEC - secs });

describe('turning computer root on needs a fresh step-up', () => {
  it('refuses false -> true without a step-up with 403 and updates nothing', async () => {
    const res = await put({ ...BODY, root_enabled: true });
    expect(res.status).toBe(HTTP_FORBIDDEN);
    expect(await res.json()).toMatchObject({ code: 'step_up_required' });
    expect(updates()).toHaveLength(0);
    expect(row.rootEnabled).toBe(false);
  });

  it('refuses a step-up acr without auth_time, and a stale step-up', async () => {
    caller = { userId: USER, acr: STEP_UP_ACR };
    expect((await put({ ...BODY, root_enabled: true })).status).toBe(HTTP_FORBIDDEN);
    caller = stepUpAgo(STEP_UP_MAX_AGE_SECS + 1);
    expect((await put({ ...BODY, root_enabled: true })).status).toBe(HTTP_FORBIDDEN);
    expect(updates()).toHaveLength(0);
  });

  it('allows false -> true with a fresh step-up', async () => {
    caller = stepUpAgo(10);
    const res = await put({ ...BODY, root_enabled: true });
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toMatchObject({ root_enabled: true, version: 1 });
    expect(updates()[0]?.req).toMatchObject({ rootEnabled: true });
  });

  it('lets true -> true, true -> false and size-only saves through without a step-up', async () => {
    row = { ...row, rootEnabled: true };
    expect((await put({ ...BODY, root_enabled: true })).status).toBe(HTTP_OK);
    expect((await put({ ...BODY, expected_version: 1, root_enabled: false })).status).toBe(HTTP_OK);
    expect((await put({ ...BODY, expected_version: 2, vcpus: 4 })).status).toBe(HTTP_OK);
    expect(updates().map((c) => c.req['rootEnabled'])).toEqual([true, false, false]);
  });

  it('answers 409 when root was on at a different version than the body expects', async () => {
    row = { ...row, rootEnabled: true, version: 3 };
    const res = await put({ ...BODY, expected_version: 2, root_enabled: true });
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'version_conflict' });
    expect(updates()).toHaveLength(0);
  });

  it('fails closed when the stored settings cannot be read', async () => {
    getError = new ConnectError('down', Code.Unavailable);
    const res = await put({ ...BODY, root_enabled: true });
    expect(res.status).toBe(HTTP_BAD_GATEWAY);
    expect(updates()).toHaveLength(0);
  });
});

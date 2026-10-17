import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { ComputerSettings, ComputerSettingsSaved } from '@magnet/api-contract';
import type { Agents, Computer } from '@magnet/guard-proto';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ComputerDeps } from './computer.js';
import { handleComputerSettings, isComputerSettingsRoute } from './computer-settings.js';

const USER = ulid();
const AGENT = ulid();
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const PATH = `/v1/agents/${AGENT}/computer/settings`;

interface Row {
  isolated: boolean;
  sharedEnabled: boolean;
  version: number;
}

let row: Row | undefined;
let agentExists = true;
let agentError: ConnectError | undefined;
let runtimeError: ConnectError | undefined;
/** Every request the fake Computer Runtime received. */
let calls: { rpc: string; req: Record<string, unknown> }[] = [];
let server: Server;
let base: string;

const DEFAULTS: Row = { isolated: false, sharedEnabled: false, version: 0 };

/** A fake Computer Runtime that owns the settings (compare-and-set on the version). */
const computer = {
  getComputerSettings: (req: Record<string, unknown>) => {
    calls.push({ rpc: 'get', req });
    if (runtimeError) return Promise.reject(runtimeError);
    return Promise.resolve(row ?? DEFAULTS);
  },
  updateComputerSettings: (req: Record<string, unknown> & Row & { expectedVersion: number }) => {
    calls.push({ rpc: 'update', req });
    if (runtimeError) return Promise.reject(runtimeError);
    if ((row?.version ?? 0) !== req.expectedVersion) {
      return Promise.reject(new ConnectError('version_conflict', Code.Aborted));
    }
    row = {
      isolated: req.isolated,
      sharedEnabled: req.sharedEnabled,
      version: req.expectedVersion + 1,
    };
    return Promise.resolve(row);
  },
} as unknown as Client<typeof Computer>;

beforeAll(async () => {
  server = createServer((req, res) => {
    const deps: ComputerDeps = {
      agents: {
        getAgent: () =>
          agentError
            ? Promise.reject(agentError)
            : agentExists
              ? Promise.resolve({})
              : Promise.reject(new ConnectError('gone', Code.NotFound)),
      } as unknown as Client<typeof Agents>,
      computer,
      now: () => 1_700_000_000_000,
    };
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    void handleComputerSettings(deps, USER, path, req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  row = undefined;
  agentExists = true;
  agentError = undefined;
  calls = [];
  runtimeError = undefined;
});

const put = (body: unknown) =>
  fetch(`${base}${PATH}`, { method: 'PUT', body: JSON.stringify(body) });

describe('computer settings', () => {
  it('recognises the route', () => {
    expect(isComputerSettingsRoute('GET', PATH)).toBe(true);
    expect(isComputerSettingsRoute('PUT', PATH)).toBe(true);
    expect(isComputerSettingsRoute('POST', PATH)).toBe(false);
  });

  it('GET returns the shared-VM defaults when nothing was saved', async () => {
    const res = await fetch(`${base}${PATH}`);
    expect(res.status).toBe(HTTP_OK);
    expect(ComputerSettings.parse(await res.json())).toEqual({
      isolated: false,
      shared_enabled: false,
      version: 0,
    });
  });

  it('PUT proxies the change to the runtime and bumps the version', async () => {
    const first = await put({ isolated: true, shared_enabled: true, expected_version: 0 });
    expect(first.status).toBe(HTTP_OK);
    expect(ComputerSettingsSaved.parse(await first.json())).toEqual({
      isolated: true,
      shared_enabled: true,
      version: 1,
      applies_on_next_wake: true,
    });
    const second = await put({ isolated: false, shared_enabled: false, expected_version: 1 });
    expect(ComputerSettingsSaved.parse(await second.json()).version).toBe(2);
    expect(calls[0]).toEqual({
      rpc: 'update',
      req: {
        userId: USER,
        agentId: AGENT,
        isolated: true,
        sharedEnabled: true,
        expectedVersion: 0,
      },
    });
  });

  it('PUT with a stale version answers 409 with the current settings', async () => {
    row = { isolated: true, sharedEnabled: false, version: 3 };
    const res = await put({ isolated: false, shared_enabled: false, expected_version: 2 });
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({
      code: 'version_conflict',
      settings: { isolated: true, version: 3 },
    });
    const dup = await put({ isolated: true, shared_enabled: true, expected_version: 0 });
    expect(dup.status).toBe(HTTP_CONFLICT);
  });

  it('PUT rejects a malformed body', async () => {
    for (const body of [{}, { isolated: 'yes', shared_enabled: false, expected_version: 0 }]) {
      expect((await put(body)).status).toBe(HTTP_BAD_REQUEST);
    }
    const extra = { isolated: true, shared_enabled: false, expected_version: 0, x: 1 };
    expect((await put(extra)).status).toBe(HTTP_BAD_REQUEST);
  });

  it.each([
    [Code.Unavailable, 503, '5'],
    [Code.Internal, 502, null],
  ])('maps registry %s to HTTP %s', async (code, status, retryAfter) => {
    agentError = new ConnectError('down', code);
    const res = await fetch(`${base}${PATH}`);
    expect([res.status, res.headers.get('retry-after')]).toEqual([status, retryAfter]);
    expect(await res.json()).toMatchObject({ code: 'registry_unavailable' });
    expect(calls).toHaveLength(0);
  });

  it("answers 404 for another user's agent and writes nothing", async () => {
    agentExists = false;
    expect((await fetch(`${base}${PATH}`)).status).toBe(HTTP_NOT_FOUND);
    const res = await put({ isolated: true, shared_enabled: false, expected_version: 0 });
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(calls).toHaveLength(0);
  });

  it('maps a runtime failure to 502 settings_unavailable', async () => {
    runtimeError = new ConnectError('down', Code.Unavailable);
    const res = await fetch(`${base}${PATH}`);
    expect(res.status).toBe(HTTP_BAD_GATEWAY);
    expect(await res.json()).toMatchObject({ code: 'settings_unavailable' });
  });

  it('maps a runtime refusal of the owner to 404', async () => {
    runtimeError = new ConnectError('not yours', Code.PermissionDenied);
    expect((await fetch(`${base}${PATH}`)).status).toBe(HTTP_NOT_FOUND);
  });
});

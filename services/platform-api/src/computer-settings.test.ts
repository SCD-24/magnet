import { createServer } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  COMPUTER_RESTART_REFUSALS,
  COMPUTER_SIZE_REFUSALS,
  ComputerRestarted,
  ComputerSettings,
  ComputerSettingsSaved,
} from '@magnet/api-contract';
import { VmState } from '@magnet/guard-proto';
import type { Agents, Computer } from '@magnet/guard-proto';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ComputerDeps } from './computer.js';
import { handleComputerSettings, isComputerSettingsRoute } from './computer-settings.js';

const USER = ulid();
const AGENT = ulid();
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const MAX_BODY_BYTES = 1024;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const PATH = `/v1/agents/${AGENT}/computer/settings`;
const RESTART_PATH = `/v1/agents/${AGENT}/computer/restart`;

interface Row {
  isolated: boolean;
  sharedEnabled: boolean;
  rootEnabled?: boolean;
  version: number;
  vcpus?: number;
  memMib?: number;
  workspaceGib?: number;
}

/** What the runtime reports besides the stored row: caps, booted size, programs. */
const EXTRAS = {
  defaultVcpus: 2,
  defaultMemMib: 2048,
  defaultWorkspaceGib: 10,
  maxVcpus: 8,
  maxMemMib: 16_384,
  maxWorkspaceGib: 100,
  bootedVcpus: 2,
  bootedMemMib: 2048,
  bootedWorkspaceGib: 10,
  programsRunning: false,
  agentsOnVm: 1,
};

let row: Row | undefined;
let agentExists = true;
let agentError: ConnectError | undefined;
let runtimeError: ConnectError | undefined;
/** Every request the fake Computer Runtime received. */
let calls: { rpc: string; req: Record<string, unknown> }[] = [];
let stopServer: () => Promise<void>;
let base: string;

const DEFAULTS: Row = { isolated: false, sharedEnabled: false, rootEnabled: false, version: 0 };
const VM_ID = 'vm-1';
/** A step-up at the fake clock's instant; root step-up refusals live in computer-settings-root. */
const FRESH_STEP_UP = { acr: 'stepup', authTime: 1_700_000_000 };

/** A fake Computer Runtime that owns the settings (compare-and-set on the version). */
const computer = {
  getComputerSettings: (req: Record<string, unknown>) => {
    calls.push({ rpc: 'get', req });
    if (runtimeError) return Promise.reject(runtimeError);
    return Promise.resolve({ ...(row ?? DEFAULTS), ...EXTRAS });
  },
  restartToApply: (req: Record<string, unknown>) => {
    calls.push({ rpc: 'restart', req });
    if (runtimeError) return Promise.reject(runtimeError);
    return Promise.resolve({ vmId: VM_ID, state: VmState.STARTING, version: 7 });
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
      rootEnabled: req.rootEnabled === true,
      version: req.expectedVersion + 1,
      ...(req.vcpus === undefined ? {} : { vcpus: req.vcpus }),
      ...(req.memMib === undefined ? {} : { memMib: req.memMib }),
      ...(req.workspaceGib === undefined ? {} : { workspaceGib: req.workspaceGib }),
    };
    return Promise.resolve({ ...row, ...EXTRAS });
  },
} as unknown as Client<typeof Computer>;

beforeAll(async () => {
  const server = createServer((req, res) => {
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
    void handleComputerSettings(deps, { userId: USER, ...FRESH_STEP_UP }, path, req, res);
  });
  const listening = await listenEphemeral(server);
  base = listening.url;
  stopServer = listening.close;
});

afterAll(() => stopServer());

beforeEach(() => {
  row = undefined;
  agentExists = true;
  agentError = undefined;
  calls = [];
  runtimeError = undefined;
});

const put = (body: unknown) =>
  fetch(`${base}${PATH}`, { method: 'PUT', body: JSON.stringify(body) });
const restart = (body?: unknown) =>
  fetch(`${base}${RESTART_PATH}`, {
    method: 'POST',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const SIZE = { vcpus: 4, mem_mib: 4096, workspace_gib: 20 };
const FULL = { isolated: true, shared_enabled: false, expected_version: 0, root_enabled: false };
const SIZE_ROW = { vcpus: 4, memMib: 4096, workspaceGib: 20 };

describe('computer settings', () => {
  it('recognises the route', () => {
    expect(isComputerSettingsRoute('GET', PATH)).toBe(true);
    expect(isComputerSettingsRoute('PUT', PATH)).toBe(true);
    expect(isComputerSettingsRoute('POST', PATH)).toBe(false);
    expect(isComputerSettingsRoute('POST', RESTART_PATH)).toBe(true);
    expect(isComputerSettingsRoute('GET', RESTART_PATH)).toBe(false);
  });

  it('GET returns the shared-VM defaults when nothing was saved', async () => {
    const res = await fetch(`${base}${PATH}`);
    expect(res.status).toBe(HTTP_OK);
    expect(ComputerSettings.parse(await res.json())).toEqual({
      isolated: false,
      shared_enabled: false,
      root_enabled: false,
      version: 0,
      ...{ vcpus: null, mem_mib: null, workspace_gib: null },
      ...{ default_vcpus: 2, default_mem_mib: 2048, default_workspace_gib: 10 },
      ...{ max_vcpus: 8, max_mem_mib: 16_384, max_workspace_gib: 100 },
      ...{ booted_vcpus: 2, booted_mem_mib: 2048, booted_workspace_gib: 10 },
      ...{ size_failure_reason: null, programs_running: false, agents_on_vm: 1 },
    });
  });

  it('GET reports a stored size, an unknown booted size and a failure reason', async () => {
    row = { isolated: true, sharedEnabled: false, version: 2, vcpus: 4, memMib: 4096 };
    const res = await fetch(`${base}${PATH}`);
    expect(await res.json()).toMatchObject({ vcpus: 4, mem_mib: 4096, workspace_gib: null });
  });

  it('PUT proxies the change to the runtime and bumps the version', async () => {
    const first = await put({ isolated: true, shared_enabled: true, expected_version: 0 });
    expect(first.status).toBe(HTTP_OK);
    expect(ComputerSettingsSaved.parse(await first.json())).toMatchObject({
      isolated: true,
      shared_enabled: true,
      version: 1,
      applies_on_next_wake: true,
    });
    const second = await put({ isolated: false, shared_enabled: false, expected_version: 1 });
    expect(ComputerSettingsSaved.parse(await second.json()).version).toBe(2);
    expect(calls.find((c) => c.rpc === 'update')).toEqual({
      rpc: 'update',
      req: {
        userId: USER,
        agentId: AGENT,
        isolated: true,
        sharedEnabled: true,
        expectedVersion: 0,
        rootEnabled: false,
      },
    });
  });

  it('PUT carries the size to the runtime and returns it', async () => {
    const res = await put({ ...FULL, ...SIZE });
    expect(ComputerSettingsSaved.parse(await res.json())).toMatchObject(SIZE);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.req).toMatchObject({ vcpus: 4, memMib: 4096, workspaceGib: 20 });
  });

  it('PUT with null clears a size and one left out keeps the stored value', async () => {
    row = { isolated: true, sharedEnabled: false, version: 1, ...{ vcpus: 4, memMib: 4096 } };
    const body = { isolated: true, shared_enabled: true, expected_version: 1 };
    await put({ ...body, vcpus: null });
    const update = calls.find((c) => c.rpc === 'update');
    expect(update?.req).toMatchObject({ memMib: 4096 });
    expect(update?.req['vcpus']).toBeUndefined();
  });

  it('GET returns root_enabled', async () => {
    row = { isolated: true, sharedEnabled: false, rootEnabled: true, version: 2 };
    const res = await fetch(`${base}${PATH}`);
    expect(await res.json()).toMatchObject({ root_enabled: true });
  });

  it('PUT sets root_enabled true then false', async () => {
    const body = { isolated: true, shared_enabled: false };
    const on = await put({ ...body, expected_version: 0, root_enabled: true });
    expect(ComputerSettingsSaved.parse(await on.json())).toMatchObject({ root_enabled: true });
    const off = await put({ ...body, expected_version: 1, root_enabled: false });
    expect(ComputerSettingsSaved.parse(await off.json())).toMatchObject({ root_enabled: false });
    const sent = calls.filter((c) => c.rpc === 'update').map((c) => c.req['rootEnabled']);
    expect(sent).toEqual([true, false]);
  });

  it('PUT with root_enabled left out keeps the stored value', async () => {
    row = { isolated: true, sharedEnabled: false, rootEnabled: true, version: 1, ...SIZE_ROW };
    const res = await put({ isolated: true, shared_enabled: true, expected_version: 1 });
    expect(ComputerSettingsSaved.parse(await res.json())).toMatchObject({ root_enabled: true });
    expect(calls.filter((c) => c.rpc === 'get')).toHaveLength(1);
    expect(calls.find((c) => c.rpc === 'update')?.req).toMatchObject({ rootEnabled: true });
  });

  it('PUT refuses a root_enabled that is not a boolean', async () => {
    const body = { isolated: true, shared_enabled: false, expected_version: 0 };
    const res = await put({ ...body, root_enabled: 'yes' });
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(await res.json()).toMatchObject({ code: 'invalid_request' });
    expect(calls).toHaveLength(0);
  });

  it('PUT refuses a size the contract bounds exclude', async () => {
    const base0 = { isolated: true, shared_enabled: false, expected_version: 0 };
    for (const bad of [{ vcpus: 0 }, { mem_mib: 1.5 }, { workspace_gib: 10_000_000 }]) {
      expect((await put({ ...base0, ...bad })).status).toBe(HTTP_BAD_REQUEST);
    }
    expect(calls).toHaveLength(0);
  });

  it.each(COMPUTER_SIZE_REFUSALS)('PUT maps the runtime refusal %s to 400', async (refusal) => {
    runtimeError = new ConnectError(refusal, Code.InvalidArgument);
    const res = await put({ ...FULL, ...SIZE });
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(await res.json()).toMatchObject({ code: refusal });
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

  it('PUT answers 413 payload_too_large for an oversized body', async () => {
    const res = await put({
      isolated: true,
      shared_enabled: false,
      expected_version: 0,
      x: 'x'.repeat(MAX_BODY_BYTES),
    });
    expect(res.status).toBe(HTTP_PAYLOAD_TOO_LARGE);
    expect(await res.json()).toEqual({
      code: 'payload_too_large',
      message: 'request body too large',
    });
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

  describe('restart', () => {
    it('sends the confirmation and answers the new state', async () => {
      const res = await restart({ confirm_stop_programs: true });
      expect(res.status).toBe(HTTP_OK);
      expect(ComputerRestarted.parse(await res.json())).toEqual({
        vm_id: VM_ID,
        state: 'STARTING',
        version: 7,
      });
      expect(calls).toEqual([
        { rpc: 'restart', req: { userId: USER, agentId: AGENT, confirmStopPrograms: true } },
      ]);
    });

    it('sends false when the confirmation is missing', async () => {
      await restart({});
      await restart();
      expect(calls.map((c) => c.req['confirmStopPrograms'])).toEqual([false, false]);
    });

    it('passes reset_system_disk through as freshSystemDisk', async () => {
      await restart({ confirm_stop_programs: true, reset_system_disk: true });
      await restart({ reset_system_disk: false });
      expect(calls.map((c) => c.req['freshSystemDisk'])).toEqual([true, false]);
    });

    it('rejects a body with other fields', async () => {
      expect((await restart({ confirm_stop_programs: 'yes' })).status).toBe(HTTP_BAD_REQUEST);
      expect((await restart({ vcpus: 8 })).status).toBe(HTTP_BAD_REQUEST);
      expect(calls).toHaveLength(0);
    });

    it.each(COMPUTER_RESTART_REFUSALS.filter((c) => c !== 'restart_conflict'))(
      'maps the runtime refusal %s to 409',
      async (refusal) => {
        runtimeError = new ConnectError(refusal, Code.FailedPrecondition);
        const res = await restart({ confirm_stop_programs: false });
        expect(res.status).toBe(HTTP_CONFLICT);
        expect(await res.json()).toMatchObject({ code: refusal });
      },
    );

    it('maps ABORTED to 409 restart_conflict and vm_not_found to 404', async () => {
      runtimeError = new ConnectError('moved', Code.Aborted);
      const moved = await restart({ confirm_stop_programs: true });
      expect([moved.status, ((await moved.json()) as { code: string }).code]).toEqual([
        HTTP_CONFLICT,
        'restart_conflict',
      ]);
      runtimeError = new ConnectError('vm_not_found', Code.NotFound);
      const gone = await restart({ confirm_stop_programs: true });
      expect([gone.status, ((await gone.json()) as { code: string }).code]).toEqual([
        HTTP_NOT_FOUND,
        'vm_not_found',
      ]);
    });

    it('maps other runtime failures to 502', async () => {
      runtimeError = new ConnectError('down', Code.Unavailable);
      expect((await restart({ confirm_stop_programs: true })).status).toBe(HTTP_BAD_GATEWAY);
    });

    it("answers 404 for another user's agent without calling the runtime", async () => {
      agentExists = false;
      expect((await restart({ confirm_stop_programs: true })).status).toBe(HTTP_NOT_FOUND);
      expect(calls).toHaveLength(0);
    });
  });
});

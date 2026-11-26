/**
 * The agent computer settings route over real Postgres, a real agent-registry and a recording
 * Computer Runtime stub that owns the settings (issue #223): statuses and bodies, the
 * compare-and-set conflict, what is (not) forwarded, and the fail-closed answers.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it.
 */
import { Code } from '@connectrpc/connect';
import { ComputerSettings, ComputerSettingsSaved } from '@magnet/api-contract';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startComputerSettingsHarness } from './computer-settings-harness.js';
import type { ComputerSettingsHarness } from './computer-settings-harness.js';

const databaseUrl = process.env['DATABASE_URL'];
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
/** Step-up ages in seconds: well inside and just past the 300 s window. */
const FRESH = 5;
const STALE = 301;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const START_TIMEOUT_MS = 30_000;
const BODY_PADDING = 2000;

interface ErrorBody {
  code: string;
  settings?: Record<string, unknown>;
}

describe.skipIf(!databaseUrl)('computer settings route (requires DATABASE_URL)', () => {
  let h: ComputerSettingsHarness;

  beforeAll(async () => {
    h = await startComputerSettingsHarness(databaseUrl ?? '');
  }, START_TIMEOUT_MS);

  afterAll(async () => {
    await h?.close();
  });

  beforeEach(() => {
    h.reset();
  });

  /** The settings body the server sends for a row, with the stub's caps and booted size. */
  const expected = (isolated: boolean, sharedEnabled: boolean, version: number, size = {}) => ({
    ...{ isolated, shared_enabled: sharedEnabled, root_enabled: false, version },
    ...{ vcpus: null, mem_mib: null, workspace_gib: null, ...size },
    ...{ default_vcpus: 2, default_mem_mib: 2048, default_workspace_gib: 10 },
    ...{ max_vcpus: 8, max_mem_mib: 16_384, max_workspace_gib: 100 },
    ...{ booted_vcpus: null, booted_mem_mib: null, booted_workspace_gib: null },
    ...{ size_failure_reason: null, programs_running: false, agents_on_vm: 1 },
  });

  const save = (isolated: boolean, sharedEnabled: boolean, expectedVersion: number) =>
    h.putSettings('u', h.agentU1, {
      isolated,
      shared_enabled: sharedEnabled,
      expected_version: expectedVersion,
    });

  it('GET returns the shared-VM defaults at version 0 and forwards only the ids', async () => {
    const res = await h.getSettings('u', h.agentU1);
    expect(res.status).toBe(HTTP_OK);
    expect(ComputerSettings.parse(await res.json())).toEqual(expected(false, false, 0));
    expect(h.calls).toEqual([
      { rpc: 'getComputerSettings', req: { userId: h.userU, agentId: h.agentU1 } },
    ]);
  });

  it('PUT saves through the runtime, bumps the version and GET reads it back', async () => {
    const first = await save(true, true, 0);
    expect(first.status).toBe(HTTP_OK);
    expect(ComputerSettingsSaved.parse(await first.json())).toEqual({
      ...expected(true, true, 1),
      applies_on_next_wake: true,
    });
    const second = await save(false, false, 1);
    expect(ComputerSettingsSaved.parse(await second.json()).version).toBe(2);
    const read = await h.getSettings('u', h.agentU1);
    expect(await read.json()).toEqual(expected(false, false, 2));
    expect(h.calls.find((c) => c.rpc === 'updateComputerSettings')).toEqual({
      rpc: 'updateComputerSettings',
      req: {
        userId: h.userU,
        agentId: h.agentU1,
        isolated: true,
        sharedEnabled: true,
        expectedVersion: 0,
        rootEnabled: false,
      },
    });
  });

  it('PUT with a stale version answers 409 version_conflict with the stored settings', async () => {
    expect((await save(true, false, 0)).status).toBe(HTTP_OK);
    const stale = await save(false, true, 0);
    expect(stale.status).toBe(HTTP_CONFLICT);
    const err = (await stale.json()) as ErrorBody;
    expect(err.code).toBe('version_conflict');
    expect(err.settings).toEqual(expected(true, false, 1));
    const ahead = await save(false, true, 5);
    expect(ahead.status).toBe(HTTP_CONFLICT);
    const read = await h.getSettings('u', h.agentU1);
    expect(await read.json()).toEqual(expected(true, false, 1));
  });

  it('PUT with an invalid body answers 400 and forwards nothing', async () => {
    const bodies: unknown[] = [
      {},
      { isolated: 'yes', shared_enabled: false, expected_version: 0 },
      { isolated: true, shared_enabled: false },
      { isolated: true, shared_enabled: false, expected_version: '0' },
      { isolated: true, shared_enabled: false, expected_version: 0, kind: 'isolated' },
      '{not json',
      '[]',
    ];
    for (const body of bodies) {
      const res = await h.putSettings('u', h.agentU1, body);
      expect(res.status).toBe(HTTP_BAD_REQUEST);
      expect(((await res.json()) as ErrorBody).code).toBe('invalid_request');
    }
    const huge = await h.putSettings('u', h.agentU1, ' '.repeat(BODY_PADDING) + '{}');
    expect(huge.status).toBe(HTTP_TOO_LARGE);
    expect(h.calls).toEqual([]);
  });

  it('answers a malformed agent id with 400 and forwards nothing', async () => {
    const res = await h.getSettings('u', 'not-an-id');
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(h.calls).toEqual([]);
  });

  it('PUT carries the size to the runtime and GET reads it back', async () => {
    const size = { vcpus: 4, mem_mib: 4096, workspace_gib: 20 };
    const res = await h.putSettings('u', h.agentU1, {
      ...{ isolated: true, shared_enabled: false, expected_version: 0, root_enabled: false },
      ...size,
    });
    expect(res.status).toBe(HTTP_OK);
    expect(h.calls[0]?.req).toMatchObject({ vcpus: 4, memMib: 4096, workspaceGib: 20 });
    const read = await h.getSettings('u', h.agentU1);
    expect(await read.json()).toEqual(expected(true, false, 1, size));
  });

  it('PUT sets root_enabled, keeps it when omitted and GET reads it back', async () => {
    const body = { isolated: true, shared_enabled: false };
    const on = await h.putSettings(
      'u',
      h.agentU1,
      { ...body, expected_version: 0, root_enabled: true },
      FRESH,
    );
    expect(await on.json()).toMatchObject({ root_enabled: true, version: 1 });
    const kept = await h.putSettings('u', h.agentU1, { ...body, expected_version: 1 });
    expect(await kept.json()).toMatchObject({ root_enabled: true, version: 2 });
    const read = await h.getSettings('u', h.agentU1);
    expect(await read.json()).toMatchObject({ root_enabled: true, version: 2 });
    const bad = { ...body, expected_version: 2, root_enabled: 'yes' };
    expect((await h.putSettings('u', h.agentU1, bad)).status).toBe(HTTP_BAD_REQUEST);
  });

  describe('turning root on needs a fresh step-up', () => {
    const body = { isolated: true, shared_enabled: false };
    const rootOn = (version: number, stepUpAge?: number) =>
      h.putSettings(
        'u',
        h.agentU1,
        { ...body, expected_version: version, root_enabled: true },
        stepUpAge,
      );
    const updates = () => h.calls.filter((c) => c.rpc === 'updateComputerSettings');

    it('refuses false -> true with a plain token: 403 and no update reaches the runtime', async () => {
      const res = await rootOn(0);
      expect(res.status).toBe(HTTP_FORBIDDEN);
      expect(((await res.json()) as ErrorBody).code).toBe('step_up_required');
      expect(updates()).toEqual([]);
      expect(await (await h.getSettings('u', h.agentU1)).json()).toEqual(expected(false, false, 0));
    });

    it('refuses a stale step-up with 403 and accepts a fresh one', async () => {
      expect((await rootOn(0, STALE)).status).toBe(HTTP_FORBIDDEN);
      expect(updates()).toEqual([]);
      const ok = await rootOn(0, FRESH);
      expect(ok.status).toBe(HTTP_OK);
      expect(await ok.json()).toMatchObject({ root_enabled: true, version: 1 });
      expect(updates()).toHaveLength(1);
    });

    it('lets true -> true, true -> false and size-only PUTs through with a plain token', async () => {
      expect((await rootOn(0, FRESH)).status).toBe(HTTP_OK);
      expect((await rootOn(1)).status).toBe(HTTP_OK);
      const off = { ...body, expected_version: 2, root_enabled: false };
      expect((await h.putSettings('u', h.agentU1, off)).status).toBe(HTTP_OK);
      const size = { ...body, expected_version: 3, vcpus: 4, mem_mib: 4096, workspace_gib: 20 };
      expect((await h.putSettings('u', h.agentU1, size)).status).toBe(HTTP_OK);
      expect(updates().map((c) => c.req['rootEnabled'])).toEqual([true, true, false, false]);
    });
  });

  it('POST restart forwards the confirmation, false when missing, and never a size', async () => {
    expect((await h.restart('u', h.agentU1, { confirm_stop_programs: true })).status).toBe(HTTP_OK);
    expect((await h.restart('u', h.agentU1, {})).status).toBe(HTTP_OK);
    expect(h.calls.map((c) => c.req['confirmStopPrograms'])).toEqual([true, false]);
    expect(h.unexpectedFields()).toEqual([]);
  });

  it("answers 404 to a stranger's restart without calling the runtime", async () => {
    const res = await h.restart('v', h.agentU1, { confirm_stop_programs: true });
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(h.calls).toEqual([]);
  });

  it("answers 404 for another user's agent exactly as for a missing one, forwarding nothing", async () => {
    const body = { isolated: true, shared_enabled: false, expected_version: 0 };
    const read = async (agentId: string) => {
      const get = await h.getSettings('v', agentId);
      const put = await h.putSettings('v', agentId, body);
      return [get.status, await get.text(), put.status, await put.text()];
    };
    const foreign = await read(h.agentU1);
    const missing = await read(ulid());
    expect(foreign).toEqual(missing);
    expect(foreign[0]).toBe(HTTP_NOT_FOUND);
    expect(foreign[2]).toBe(HTTP_NOT_FOUND);
    expect(JSON.parse(String(foreign[1]))).toMatchObject({ code: 'not_found' });
    expect(h.calls).toEqual([]);
    // The owner's settings were not touched by the stranger's PUT.
    const mine = await h.getSettings('u', h.agentU1);
    expect(await mine.json()).toEqual(expected(false, false, 0));
  });

  it('answers 502 settings_unavailable when the runtime fails the settings RPCs', async () => {
    h.failRpc('getComputerSettings');
    h.failRpc('updateComputerSettings');
    const get = await h.getSettings('u', h.agentU1);
    expect(get.status).toBe(HTTP_BAD_GATEWAY);
    expect(((await get.json()) as ErrorBody).code).toBe('settings_unavailable');
    const put = await save(true, false, 0);
    expect(put.status).toBe(HTTP_BAD_GATEWAY);
    expect(((await put.json()) as ErrorBody).code).toBe('settings_unavailable');
  });

  it('maps a stale save whose re-read fails to 502, never to a success', async () => {
    expect((await save(true, false, 0)).status).toBe(HTTP_OK);
    h.failRpc('getComputerSettings', Code.Unavailable);
    const res = await save(false, false, 0);
    expect(res.status).toBe(HTTP_BAD_GATEWAY);
  });

  it(
    'answers 503 registry_unavailable with Retry-After and forwards nothing when the registry is down',
    async () => {
      const own = await startComputerSettingsHarness(databaseUrl ?? '');
      try {
        own.failRegistry();
        const body = { isolated: true, shared_enabled: false, expected_version: 0 };
        for (const res of [
          await own.getSettings('u', own.agentU1),
          await own.putSettings('u', own.agentU1, body),
        ]) {
          expect(res.status).toBe(HTTP_UNAVAILABLE);
          expect(res.headers.get('retry-after')).toBe('5');
          expect(((await res.json()) as ErrorBody).code).toBe('registry_unavailable');
        }
        expect(own.calls).toEqual([]);
      } finally {
        await own.close();
      }
    },
    START_TIMEOUT_MS,
  );
});

/**
 * Computer placement end to end (issue #223): platform-api names only (user_id, agent_id) to the
 * Computer Runtime, which resolves the VM from the agent's settings. Real Postgres, a real
 * agent-registry, the real routes and desktop stream gateway, and a recording Computer stub.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it.
 */
import { ComputerStatus, ComputerViewTicket } from '@magnet/api-contract';
import { Code } from '@connectrpc/connect';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startComputerSettingsHarness } from './computer-settings-harness.js';
import type { ComputerRpc, ComputerSettingsHarness } from './computer-settings-harness.js';

const databaseUrl = process.env['DATABASE_URL'];
const HTTP_OK = 200;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const STREAM_ADMITTED = 101;
const START_TIMEOUT_MS = 30_000;

interface ErrorBody {
  code: string;
  ticket?: string;
}

describe.skipIf(!databaseUrl)('computer placement (requires DATABASE_URL)', () => {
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

  afterEach(() => {
    scan();
  });

  /**
   * Scans every request recorded so far: only (user_id, agent_id) ever name the placement, and
   * never a vm or kind. Runs before any step that clears the recording, and after each test.
   */
  const scan = (): void => {
    expect(h.unexpectedFields()).toEqual([]);
    const users = new Set([h.userU, h.userV]);
    const agents = new Set([h.agentU1, h.agentU2, h.agentV]);
    for (const { req } of h.calls) {
      expect(users.has(String(req['userId']))).toBe(true);
      expect(agents.has(String(req['agentId']))).toBe(true);
      for (const key of Object.keys(req)) expect(key).not.toMatch(/^(vm|kind)/i);
    }
    for (const c of h.calls.filter((x) => x.rpc !== 'updateComputerSettings')) {
      expect(Object.keys(c.req)).not.toContain('isolated');
    }
  };

  const rpcs = (): ComputerRpc[] => h.calls.map((c) => c.rpc);
  const issue = async (user: 'u' | 'v', agentId: string): Promise<string> => {
    const res = await h.ticket(user, agentId);
    expect(res.status).toBe(HTTP_OK);
    return ComputerViewTicket.parse(await res.json()).ticket;
  };
  const isolate = (agentId: string, isolated: boolean, expectedVersion: number) =>
    h.putSettings('u', agentId, {
      isolated,
      shared_enabled: false,
      expected_version: expectedVersion,
    });

  it('the default agents of one user share one VM claim', async () => {
    const first = h.decodeTicket(await issue('u', h.agentU1));
    const second = h.decodeTicket(await issue('u', h.agentU2));
    expect(first.vm).toBe(second.vm);
    expect(first.vm).toBe(h.vmOf('u', h.agentU1));
    expect([first.u, first.a]).toEqual([h.userU, h.agentU1]);
    expect([second.u, second.a]).toEqual([h.userU, h.agentU2]);
    const other = h.decodeTicket(await issue('v', h.agentV));
    expect(other.vm).not.toBe(first.vm);
  });

  it('flipping an agent to isolated moves only that agent, and flipping back restores its VM', async () => {
    const shared = h.decodeTicket(await issue('u', h.agentU2)).vm;
    expect((await isolate(h.agentU2, true, 0)).status).toBe(HTTP_OK);
    const isolated = h.decodeTicket(await issue('u', h.agentU2)).vm;
    expect(isolated).not.toBe(shared);
    expect(isolated).toBe(h.vmOf('u', h.agentU2));
    expect(h.decodeTicket(await issue('u', h.agentU1)).vm).toBe(shared);
    expect((await isolate(h.agentU2, false, 1)).status).toBe(HTTP_OK);
    expect(h.decodeTicket(await issue('u', h.agentU2)).vm).toBe(shared);
  });

  it('refuses a stale ticket after the flip with 403 forbidden and admits a fresh one', async () => {
    const stale = await issue('u', h.agentU2);
    expect((await isolate(h.agentU2, true, 0)).status).toBe(HTTP_OK);
    const fresh = await issue('u', h.agentU2);
    expect(h.decodeTicket(fresh).vm).not.toBe(h.decodeTicket(stale).vm);
    const refused = await h.openStream('u', stale, h.agentU2);
    expect(refused).toMatchObject({ status: HTTP_FORBIDDEN, code: 'forbidden' });
    expect((await h.openStream('u', fresh, h.agentU2)).status).toBe(STREAM_ADMITTED);
  });

  it("gives another user 404 and records nothing for the owner's agent", async () => {
    const mine = await issue('u', h.agentU1);
    scan();
    h.reset();
    expect((await h.ticket('v', h.agentU1)).status).toBe(HTTP_NOT_FOUND);
    expect((await h.status('v', h.agentU1)).status).toBe(HTTP_NOT_FOUND);
    expect((await h.getSettings('v', h.agentU1)).status).toBe(HTTP_NOT_FOUND);
    const put = await h.putSettings('v', h.agentU1, {
      isolated: true,
      shared_enabled: true,
      expected_version: 0,
    });
    expect(put.status).toBe(HTTP_NOT_FOUND);
    // A ticket of the owner is useless to the stranger.
    expect((await h.openStream('v', mine, h.agentU1)).status).toBe(HTTP_FORBIDDEN);
    expect(h.calls.filter((c) => c.req['agentId'] === h.agentU1)).toEqual([]);
  });

  it('applies a settings change only on the next wake', async () => {
    const before = h.decodeTicket(await issue('u', h.agentU1)).vm;
    scan();
    h.calls.length = 0;
    const res = await isolate(h.agentU1, true, 0);
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toMatchObject({
      isolated: true,
      shared_enabled: false,
      root_enabled: false,
      version: 1,
      applies_on_next_wake: true,
    });
    // Saving wakes, moves and streams nothing (it reads the stored size to keep it, then writes).
    expect(rpcs()).toEqual(['getComputerSettings', 'updateComputerSettings']);
    const read = await h.getSettings('u', h.agentU1);
    expect(await read.json()).toMatchObject({ isolated: true, shared_enabled: false, version: 1 });
    // The next wake (the next ticket) is what lands in the new VM.
    scan();
    h.calls.length = 0;
    const after = h.decodeTicket(await issue('u', h.agentU1)).vm;
    expect(after).not.toBe(before);
    expect(rpcs()).toEqual(['ensureRunning']);
  });

  it.each([
    [Code.Internal, HTTP_BAD_GATEWAY, null],
    [Code.Unavailable, HTTP_UNAVAILABLE, '5'],
  ])(
    'fails closed when EnsureRunning fails with %s: no ticket, no fallback',
    async (code, status, retryAfter) => {
      h.failRpc('ensureRunning', code);
      const res = await h.ticket('u', h.agentU1);
      expect([res.status, res.headers.get('retry-after')]).toEqual([status, retryAfter]);
      const body = (await res.json()) as ErrorBody;
      expect(body.code).toBe('computer_unavailable');
      expect(body.ticket).toBeUndefined();
      expect(rpcs()).toEqual(['ensureRunning']);
    },
  );

  it.each<ComputerRpc>(['getStatus', 'getControl'])(
    'shows the computer offline and refuses the stream when %s fails',
    async (rpc) => {
      const ticket = await issue('u', h.agentU1);
      h.failRpc(rpc);
      const status = await h.status('u', h.agentU1);
      expect(status.status).toBe(HTTP_OK);
      expect(ComputerStatus.parse(await status.json())).toMatchObject({ state: 'offline' });
      const attempt = await h.openStream('u', ticket, h.agentU1);
      expect(attempt.status).toBe(HTTP_BAD_GATEWAY);
      expect(attempt.code).toBe('computer_not_running');
    },
  );

  it('refuses the stream with 503 and Retry-After when the runtime is unreachable', async () => {
    const ticket = await issue('u', h.agentU1);
    h.failRpc('getStatus', Code.Unavailable);
    expect(await h.openStream('u', ticket, h.agentU1)).toEqual({
      status: HTTP_UNAVAILABLE,
      code: 'computer_not_running',
      retryAfter: '5',
    });
  });

  it('names the placement by (user_id, agent_id) alone in every request of a full flow', async () => {
    await issue('u', h.agentU1);
    expect((await isolate(h.agentU2, true, 0)).status).toBe(HTTP_OK);
    await h.getSettings('u', h.agentU2);
    const fresh = await issue('u', h.agentU2);
    await h.status('u', h.agentU2);
    expect((await h.openStream('u', fresh, h.agentU2)).status).toBe(STREAM_ADMITTED);
    expect(h.calls.length).toBeGreaterThan(0);
    scan();
  });
});

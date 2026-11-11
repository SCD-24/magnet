/**
 * The caller's shared computer status route (`GET /v1/computer`) over real Postgres, a real
 * agent-registry and the recording Computer Runtime stub: the caller's own user id is the only
 * thing forwarded, and the runtime's agent ids are named through the registry, dropping any id
 * the registry does not know for this caller.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it.
 */
import { SharedComputerStatus } from '@magnet/api-contract';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startComputerSettingsHarness } from './computer-settings-harness.js';
import type { ComputerSettingsHarness } from './computer-settings-harness.js';

const databaseUrl = process.env['DATABASE_URL'];
const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const START_TIMEOUT_MS = 30_000;

describe.skipIf(!databaseUrl)('shared computer status route (requires DATABASE_URL)', () => {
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

  it("names the caller's agents, drops unknown and foreign ids, forwards only the user", async () => {
    h.setSharedAgents([h.agentU1, h.agentV, ulid(), h.agentU2]);
    const res = await h.sharedStatus('u');
    expect(res.status).toBe(HTTP_OK);
    const body = SharedComputerStatus.parse(await res.json());
    expect(body).toMatchObject({ exists: true, vm_id: `vm-shared-${h.userU}`, state: 'RUNNING' });
    expect(body.agents.map((a) => a.id)).toEqual([h.agentU1, h.agentU2]);
    expect(body.root_agents).toEqual([]);
    expect(h.calls).toEqual([{ rpc: 'getSharedComputer', req: { userId: h.userU } }]);
    expect(h.unexpectedFields()).toEqual([]);
  });

  it('refuses a caller without a token and forwards nothing', async () => {
    const res = await fetch(`${h.base}/v1/computer`);
    expect(res.status).toBe(HTTP_UNAUTHORIZED);
    expect(h.calls).toEqual([]);
  });
});

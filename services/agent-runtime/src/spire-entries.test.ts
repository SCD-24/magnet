import { fakePool } from '@magnet/db/testing';
import { createLogger } from '@magnet/service-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SPIRE_CALL_TIMEOUT_MS,
  createSpireEntries,
  spireEntriesFromConfig,
} from './spire-entries.js';
import type { SpireEntryClient } from './spire-entries.js';
import { createRuntimeActivities } from './activities.js';
import { handleAgentDeleted } from './agent-deleted-subscriber.js';
import type { RoutingDeps } from './routing.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const ENTRY_ID = 'b7a1c0de-1111-4222-8333-444455556666';
const CODE_OK = 0;
const CODE_NOT_FOUND = 5;
const CODE_ALREADY_EXISTS = 6;
const CODE_UNAVAILABLE = 14;

const ok = { code: CODE_OK, message: 'OK' };

function fakeClient() {
  const client = {
    batchCreateEntry: vi.fn<SpireEntryClient['batchCreateEntry']>(() =>
      Promise.resolve({ results: [{ status: ok }] }),
    ),
    listEntries: vi.fn<SpireEntryClient['listEntries']>(() =>
      Promise.resolve({ entries: [{ id: ENTRY_ID }] }),
    ),
    batchDeleteEntry: vi.fn<SpireEntryClient['batchDeleteEntry']>(() =>
      Promise.resolve({ results: [{ id: ENTRY_ID, status: ok }] }),
    ),
  };
  const logger = createLogger('test', 'silent');
  const warn = vi.spyOn(logger, 'warn');
  return { client, logger, warn, spire: createSpireEntries({ client, logger }) };
}

describe('ensureAgentEntry', () => {
  it('creates the agent entry with the contract SPIFFE ID, parent and selector', async () => {
    const t = fakeClient();
    await t.spire.ensureAgentEntry(AGENT);
    expect(t.client.batchCreateEntry).toHaveBeenCalledWith({
      entries: [
        {
          spiffeId: { trustDomain: 'magnet.local', path: `/agent/${AGENT}` },
          parentId: {
            trustDomain: 'magnet.local',
            path: '/spire/agent/x509pop/spire-agent',
          },
          selectors: [{ type: 'magnet', value: `agent:${AGENT}` }],
        },
      ],
    });
  });

  it('treats ALREADY_EXISTS as success', async () => {
    const t = fakeClient();
    t.client.batchCreateEntry.mockResolvedValueOnce({
      results: [{ status: { code: CODE_ALREADY_EXISTS, message: 'similar entry exists' } }],
    });
    await expect(t.spire.ensureAgentEntry(AGENT)).resolves.toBeUndefined();
  });

  it('recreates the entry on a later ensure after the server lost it', async () => {
    const t = fakeClient();
    await t.spire.ensureAgentEntry(AGENT);
    // The SPIRE datastore is reset here: the entry is gone, so the next ensure must create it again.
    await t.spire.ensureAgentEntry(AGENT);
    expect(t.client.batchCreateEntry).toHaveBeenCalledTimes(2);
  });

  it('throws on any other status and retries on the next call', async () => {
    const t = fakeClient();
    t.client.batchCreateEntry.mockResolvedValueOnce({
      results: [{ status: { code: CODE_UNAVAILABLE, message: 'down' } }],
    });
    await expect(t.spire.ensureAgentEntry(AGENT)).rejects.toThrow(/down/);
    await t.spire.ensureAgentEntry(AGENT);
    expect(t.client.batchCreateEntry).toHaveBeenCalledTimes(2);
  });

  /** A create call held open until `settle` is called. */
  function heldCreate(t: ReturnType<typeof fakeClient>) {
    const held: { settle: (failure?: Error) => void } = { settle: () => undefined };
    t.client.batchCreateEntry.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          held.settle = (failure) =>
            failure === undefined ? resolve({ results: [{ status: ok }] }) : reject(failure);
        }),
    );
    return held;
  }

  it('shares one call between overlapping ensures of one agent, then calls again', async () => {
    const t = fakeClient();
    const held = heldCreate(t);
    const both = Promise.all([t.spire.ensureAgentEntry(AGENT), t.spire.ensureAgentEntry(AGENT)]);
    expect(t.client.batchCreateEntry).toHaveBeenCalledTimes(1);
    held.settle();
    await both;
    await t.spire.ensureAgentEntry(AGENT);
    expect(t.client.batchCreateEntry).toHaveBeenCalledTimes(2);
  });

  it('gives a shared call failure to both waiters, and the next ensure retries', async () => {
    const t = fakeClient();
    const held = heldCreate(t);
    const first = expect(t.spire.ensureAgentEntry(AGENT)).rejects.toThrow('spire down');
    const second = expect(t.spire.ensureAgentEntry(AGENT)).rejects.toThrow('spire down');
    held.settle(new Error('spire down'));
    await Promise.all([first, second]);
    await t.spire.ensureAgentEntry(AGENT);
    expect(t.client.batchCreateEntry).toHaveBeenCalledTimes(2);
  });
});

describe('removeAgentEntry', () => {
  it('deletes the entries listed for the agent SPIFFE ID', async () => {
    const t = fakeClient();
    await t.spire.removeAgentEntry(AGENT);
    expect(t.client.listEntries).toHaveBeenCalledWith({
      filter: { bySpiffeId: { trustDomain: 'magnet.local', path: `/agent/${AGENT}` } },
    });
    expect(t.client.batchDeleteEntry).toHaveBeenCalledWith({ ids: [ENTRY_ID] });
  });

  it('succeeds without deleting when no entry exists', async () => {
    const t = fakeClient();
    t.client.listEntries.mockResolvedValueOnce({ entries: [] });
    await t.spire.removeAgentEntry(AGENT);
    expect(t.client.batchDeleteEntry).not.toHaveBeenCalled();
  });

  it('treats NOT_FOUND on delete as success', async () => {
    const t = fakeClient();
    t.client.batchDeleteEntry.mockResolvedValueOnce({
      results: [{ id: ENTRY_ID, status: { code: CODE_NOT_FOUND, message: 'gone' } }],
    });
    await expect(t.spire.removeAgentEntry(AGENT)).resolves.toBeUndefined();
  });

  it('registers the agent again after removal', async () => {
    const t = fakeClient();
    await t.spire.ensureAgentEntry(AGENT);
    await t.spire.removeAgentEntry(AGENT);
    await t.spire.ensureAgentEntry(AGENT);
    expect(t.client.batchCreateEntry).toHaveBeenCalledTimes(2);
  });
});

describe('removeAgentEntry timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects when the SPIRE server hangs past the call timeout', async () => {
    vi.useFakeTimers();
    const t = fakeClient();
    t.client.listEntries.mockImplementationOnce(() => new Promise(() => undefined));
    const settled = expect(t.spire.removeAgentEntry(AGENT)).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(SPIRE_CALL_TIMEOUT_MS);
    await settled;
  });
});

describe('agent.deleted', () => {
  it('removes the agent SPIRE entry', async () => {
    const t = fakeClient();
    const deps = {
      pool: fakePool({ handler: () => [] }).pool,
      logger: createLogger('test', 'silent'),
      spire: t.spire,
    } as unknown as RoutingDeps;
    await handleAgentDeleted(deps, { id: 'E', user_id: USER, payload: { agent_id: AGENT } });
    expect(t.client.batchDeleteEntry).toHaveBeenCalledWith({ ids: [ENTRY_ID] });
  });
});

describe('buildContext', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function wired(t: ReturnType<typeof fakeClient>) {
    return createRuntimeActivities({
      pool: fakePool({ handler: () => [] }).pool,
      memory: { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) },
      agents: { getAgent: vi.fn().mockResolvedValue({ instructions: 'i', modelClass: 'triage' }) },
      spire: t.spire,
      logger: t.logger,
    });
  }
  const req = { userId: USER, agentId: AGENT, threadId: 'T' };

  it('registers the agent entry before the worker gets the context', async () => {
    const t = fakeClient();
    await wired(t).buildContext(req);
    expect(t.client.batchCreateEntry).toHaveBeenCalledTimes(1);
  });

  it('returns the context and logs a warning when registration is rejected', async () => {
    const t = fakeClient();
    t.client.batchCreateEntry.mockRejectedValueOnce(new Error('spire down'));
    const result = await wired(t).buildContext(req);
    expect(result.instructions).toBe('i');
    expect(t.warn.mock.calls.map((c) => c[0])).toContainEqual(
      expect.objectContaining({
        event: 'spire.entry.register_failed',
        agentId: AGENT,
        error: 'spire down',
      }),
    );
  });

  it('returns within the call timeout when the SPIRE server hangs', async () => {
    vi.useFakeTimers();
    const t = fakeClient();
    t.client.batchCreateEntry.mockImplementationOnce(() => new Promise(() => undefined));
    const pending = wired(t).buildContext(req);
    await vi.advanceTimersByTimeAsync(SPIRE_CALL_TIMEOUT_MS);
    await expect(pending).resolves.toMatchObject({ instructions: 'i' });
    expect(t.warn.mock.calls.map((c) => c[0])).toContainEqual(
      expect.objectContaining({ event: 'spire.entry.register_failed' }),
    );
  });

  it('registers on a later task after a failed registration', async () => {
    const t = fakeClient();
    t.client.batchCreateEntry.mockRejectedValueOnce(new Error('spire down'));
    const activities = wired(t);
    await activities.buildContext(req);
    await activities.buildContext(req);
    await activities.buildContext(req);
    expect(t.client.batchCreateEntry).toHaveBeenCalledTimes(3);
  });
});

describe('disabled path', () => {
  it('is a no-op and logs once when SPIRE_SERVER_ADDRESS is unset', async () => {
    const logger = createLogger('test', 'silent');
    const warn = vi.spyOn(logger, 'warn');
    const spire = spireEntriesFromConfig({}, logger);
    await spire.ensureAgentEntry(AGENT);
    await spire.removeAgentEntry(AGENT);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ event: 'spire.disabled' });
  });
});

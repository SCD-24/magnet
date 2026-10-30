import { createLogger } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import { createSpireEntries } from '../spire-entries.js';
import type { SpireEntryClient } from '../spire-entries.js';
import { main, parseRegisterArgs, registerEntry } from './register-entry.js';

const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const ENTRY_ID = 'b7a1c0de-1111-4222-8333-444455556666';
const ok = { code: 0, message: 'OK' };

function fakeSpire() {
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
  return { client, spire: createSpireEntries({ client, logger: createLogger('test', 'silent') }) };
}

describe('parseRegisterArgs', () => {
  it('reads --agent and defaults to registering', () => {
    expect(parseRegisterArgs(['--agent', AGENT])).toEqual({ agentId: AGENT, remove: false });
  });

  it('reads --remove', () => {
    expect(parseRegisterArgs(['--agent', AGENT, '--remove'])).toEqual({
      agentId: AGENT,
      remove: true,
    });
  });

  it('names a missing --agent', () => {
    expect(() => parseRegisterArgs([])).toThrow('--agent');
  });
});

describe('registerEntry', () => {
  it('creates the agent entry through the Entry API client', async () => {
    const t = fakeSpire();
    await registerEntry({ agentId: AGENT, remove: false }, t.spire);
    const entry = t.client.batchCreateEntry.mock.calls[0]?.[0].entries[0];
    expect(entry?.spiffeId).toEqual({ trustDomain: 'magnet.local', path: `/agent/${AGENT}` });
    expect(t.client.batchDeleteEntry).not.toHaveBeenCalled();
  });

  it('removes the agent entry through the Entry API client', async () => {
    const t = fakeSpire();
    await registerEntry({ agentId: AGENT, remove: true }, t.spire);
    expect(t.client.batchDeleteEntry).toHaveBeenCalledWith({ ids: [ENTRY_ID] });
    expect(t.client.batchCreateEntry).not.toHaveBeenCalled();
  });
});

describe('main', () => {
  it('refuses to run without SPIRE_SERVER_ADDRESS rather than silently doing nothing', async () => {
    await expect(main(['--agent', AGENT], { LOG_LEVEL: 'silent' })).rejects.toThrow(
      'SPIRE_SERVER_ADDRESS',
    );
  });
});

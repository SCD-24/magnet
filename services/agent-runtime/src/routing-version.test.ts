import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createTaskFromSeed } from './routing.js';
import { MissingActiveVersionError } from './routing-version.js';
import type { RoutingDeps, TaskSeed } from './routing.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FAY';

const seed = {
  row: { id: EVENT, user_id: USER },
  agentId: AGENT,
  goal: 'g',
  requestedBy: 'user',
  hop: 0,
  correlationId: null,
  run: { root: EVENT },
  input: { threadId: 'T', mode: 'normal' },
} as unknown as TaskSeed;

/** Deps whose registry answers `getAgent`; the pool and workflow start are spies. */
function setup(getAgent: () => Promise<{ definitionVersion?: string }>) {
  const connect = vi.fn(() => Promise.reject(new Error('the pool must not be used')));
  const start = vi.fn().mockResolvedValue(undefined);
  const deps = {
    pool: { connect } as unknown as pg.Pool,
    agents: { getAgent },
    temporal: { workflow: { start } },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    newId: () => '01ARZ3NDEKTSV4RRFFQ69G5FB1',
  } as unknown as RoutingDeps;
  return { deps, connect, start };
}

describe('createTaskFromSeed without a readable active version (#678)', () => {
  it.each([
    ['an empty version', () => Promise.resolve({})],
    ['an unparsable version', () => Promise.resolve({ definitionVersion: 'x' })],
  ])('creates no task, starts no workflow and names the agent for %s', async (_n, getAgent) => {
    const { deps, connect, start } = setup(getAgent);
    const failure = createTaskFromSeed(deps, seed);
    await expect(failure).rejects.toBeInstanceOf(MissingActiveVersionError);
    await expect(failure).rejects.toThrow(`for agent ${AGENT};`);
    expect(connect).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('skips a NotFound (archived) agent without a task, a workflow or a retry', async () => {
    const getAgent = () => Promise.reject(new ConnectError('no agent', Code.NotFound));
    const { deps, connect, start } = setup(getAgent);
    await expect(createTaskFromSeed(deps, seed)).resolves.toBeUndefined();
    expect(connect).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(deps.logger.warn).toHaveBeenCalled();
  });

  it('rethrows other registry errors so the event is retried', async () => {
    const { deps } = setup(() => Promise.reject(new ConnectError('down', Code.Unavailable)));
    await expect(createTaskFromSeed(deps, seed)).rejects.toThrow('down');
  });
});

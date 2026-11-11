import type { Logger } from '@magnet/service-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeActivities } from './activities.js';
import { createAgentDeletedSubscriber } from './agent-deleted-subscriber.js';
import { configSchema } from './config.js';
import { spireEntriesFromConfig } from './spire-entries.js';
import type { SpireEntries } from './spire-entries.js';
import { startRuntime } from './runtime.js';
import type { RuntimeConfig } from './runtime.js';

const fakes = vi.hoisted(() => {
  const subscriber = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  const spire: SpireEntries = {
    ensureAgentEntry: vi.fn(async () => {}),
    removeAgentEntry: vi.fn(async () => {}),
  };
  const connection = { close: vi.fn(async () => {}) };
  const worker = { run: vi.fn(async () => {}), shutdown: vi.fn() };
  const pool = { end: vi.fn(async () => {}) };
  return { subscriber, spire, connection, worker, pool };
});

vi.mock('@magnet/db', () => ({ createPool: vi.fn(() => fakes.pool) }));
vi.mock('@temporalio/client', () => ({
  Client: class {},
  Connection: { connect: vi.fn(async () => fakes.connection) },
}));
vi.mock('@temporalio/worker', () => ({
  NativeConnection: { connect: vi.fn(async () => fakes.connection) },
  Worker: { create: vi.fn(async () => fakes.worker) },
}));
vi.mock('./activities.js', () => ({ createRuntimeActivities: vi.fn(() => ({})) }));
vi.mock('./agent-deleted-subscriber.js', () => ({
  createAgentDeletedSubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./agent-message-subscriber.js', () => ({
  createAgentMessageSubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./agent-reply-return.js', () => ({
  createAgentReplyReturnSubscriber: vi.fn(() => fakes.subscriber),
  createTaskFailedReturnSubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./control-subscriber.js', () => ({
  createControlSubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./held-wake-approval-subscriber.js', () => ({
  createHeldWakeApprovalSubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./keep-awake-check-subscriber.js', () => ({
  createKeepAwakeCheckSubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./room-reply-subscriber.js', () => ({
  createRoomReplySubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./subscriber.js', () => ({ createSubscriber: vi.fn(() => fakes.subscriber) }));
vi.mock('./poller-monitor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./poller-monitor.js')>()),
  createPollerMonitor: vi.fn(() => ({ start: vi.fn(), stop: vi.fn() })),
}));
vi.mock('./spire-entries.js', () => ({ spireEntriesFromConfig: vi.fn(() => fakes.spire) }));

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

const config = configSchema.parse({
  DATABASE_URL: 'postgres://db',
  REGISTRY_URL: 'http://registry:4001',
  MEMORY_ENGINE_URL: 'http://memory-engine:4002',
  SPIRE_SERVER_ADDRESS: 'http://spire-server:8081',
}) as RuntimeConfig;

afterEach(() => {
  vi.clearAllMocks();
});

describe('startRuntime SPIRE entries client', () => {
  it('builds one client and passes that same instance to activities and the agent-deleted subscriber', async () => {
    const runtime = await startRuntime(config, logger);

    expect(spireEntriesFromConfig).toHaveBeenCalledTimes(1);
    expect(spireEntriesFromConfig).toHaveBeenCalledWith(config, logger);
    expect(vi.mocked(createRuntimeActivities).mock.calls[0]?.[0]?.spire).toBe(fakes.spire);
    expect(vi.mocked(createAgentDeletedSubscriber).mock.calls[0]?.[0]?.spire).toBe(fakes.spire);

    await runtime.close();
  });
});

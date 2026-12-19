import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelLinks } from '@magnet/guard-proto';
import { createGrpcClient } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import { Context } from '@temporalio/activity';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeActivities } from './activities.js';
import { createAgentDeletedSubscriber } from './agent-deleted-subscriber.js';
import { createControlSubscriber } from './control-subscriber.js';
import { configSchema } from './config.js';
import { createSubscriber } from './subscriber.js';
import { spireEntriesFromConfig } from './spire-entries.js';
import type { SpireEntries } from './spire-entries.js';
import { startRuntime } from './runtime.js';
import { createWorkItemWakeSubscriber } from './work-item-wake-budget.js';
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
  const activityContext = { heartbeat: vi.fn(), cancellationSignal: new AbortController().signal };
  return { subscriber, spire, connection, worker, pool, activityContext };
});

vi.mock('@magnet/service-kit', async (importOriginal) => {
  const real = await importOriginal<typeof import('@magnet/service-kit')>();
  return { ...real, createGrpcClient: vi.fn(real.createGrpcClient) };
});
vi.mock('@magnet/db', () => ({ createPool: vi.fn(() => fakes.pool) }));
vi.mock('@temporalio/client', () => ({
  Client: class {
    constructor(readonly options: { dataConverter?: { payloadCodecs?: unknown[] } }) {}
  },
  Connection: { connect: vi.fn(async () => fakes.connection) },
}));
vi.mock('@temporalio/activity', () => ({
  Context: { current: vi.fn(() => fakes.activityContext) },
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
  createTaskCancelledReturnSubscriber: vi.fn(() => fakes.subscriber),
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
vi.mock('./programs-restored-subscriber.js', () => ({
  createProgramsRestoredSubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./restore-fell-back-subscriber.js', () => ({
  createRestoreFellBackSubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./room-reply-subscriber.js', () => ({
  createRoomReplySubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./wake-fired-subscriber.js', () => ({
  createWakeFiredSubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./subscriber.js', () => ({ createSubscriber: vi.fn(() => fakes.subscriber) }));
vi.mock('./question-answered-subscriber.js', () => ({
  createQuestionAnsweredSubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./work-item-wake-budget.js', () => ({
  createWorkItemWakeSubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./thread-compact-subscriber.js', () => ({
  createThreadCompactSubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./account-erasure-subscriber.js', () => ({
  createAccountErasureSubscriber: vi.fn(() => fakes.subscriber),
}));
vi.mock('./task-cancel-subscriber.js', () => ({
  createTaskCancelSubscriber: vi.fn(() => fakes.subscriber),
}));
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

const tlsDir = mkdtempSync(join(tmpdir(), 'runtime-delivery-'));
const [cert, key, ca] = ['cert.pem', 'key.pem', 'ca.pem'].map((name) => {
  const path = join(tlsDir, name);
  writeFileSync(path, 'placeholder');
  return path;
});

afterEach(() => {
  vi.clearAllMocks();
});
afterAll(() => {
  rmSync(tlsDir, { recursive: true, force: true });
});

describe('startRuntime ChannelLinks transport', () => {
  const deliveryConfig = (registryMtlsUrl: string) =>
    configSchema.parse({
      DATABASE_URL: 'postgres://db',
      REGISTRY_URL: 'http://registry:4001',
      MEMORY_ENGINE_URL: 'http://memory-engine:4002',
      CHANNEL_GATEWAY_NOTIFY_URL: 'https://channel-gateway:4021',
      REGISTRY_MTLS_URL: registryMtlsUrl,
      WEB_APP_URL: 'http://localhost:5173',
      RUNTIME_TLS_CERT: cert,
      RUNTIME_TLS_KEY: key,
      RUNTIME_TLS_CA: ca,
    }) as RuntimeConfig;
  const channelLinksOptions = () =>
    vi.mocked(createGrpcClient).mock.calls.find(([service]) => service === ChannelLinks)?.[1];

  it('starts plaintext for an http:// REGISTRY_MTLS_URL (Compose serves the registry plaintext)', async () => {
    const runtime = await startRuntime(deliveryConfig('http://agent-registry:4101'), logger);

    expect(channelLinksOptions()?.baseUrl).toBe('http://agent-registry:4101');
    expect(channelLinksOptions()?.tls).toBeUndefined();
    await runtime.close();
  });

  it('uses mTLS for an https:// REGISTRY_MTLS_URL', async () => {
    const runtime = await startRuntime(deliveryConfig('https://agent-registry:4101'), logger);

    expect(channelLinksOptions()?.tls).toMatchObject({ cert: expect.any(Buffer) });
    await runtime.close();
  });
});

describe('startRuntime Temporal payload codec (#946)', () => {
  /** A valid TEMPORAL_PAYLOAD_KEY: 32 zero bytes, a test key only. */
  const KEY = 'test:' + Buffer.alloc(32).toString('base64');
  const withKey = configSchema.parse({
    DATABASE_URL: 'postgres://db',
    REGISTRY_URL: 'http://registry:4001',
    MEMORY_ENGINE_URL: 'http://memory-engine:4002',
    TEMPORAL_PAYLOAD_KEY: KEY,
  }) as RuntimeConfig;
  type Built = { options: { dataConverter?: { payloadCodecs?: unknown[] } } };

  it('hands the one Client built with the payload codec to task routing and the control subscriber', async () => {
    const runtime = await startRuntime(withKey, logger);

    const routing = vi.mocked(createSubscriber).mock.calls[0]?.[0].temporal as unknown as Built;
    const control = vi.mocked(createControlSubscriber).mock.calls[0]?.[0]
      .temporal as unknown as Built;
    expect(routing.options.dataConverter?.payloadCodecs).toHaveLength(1);
    expect(control).toBe(routing);
    await runtime.close();
  });

  it('builds that Client without a data converter only when no key is set (dev and Compose)', async () => {
    const runtime = await startRuntime(config, logger);

    const routing = vi.mocked(createSubscriber).mock.calls[0]?.[0].temporal as unknown as Built;
    expect(routing.options.dataConverter).toBeUndefined();
    await runtime.close();
  });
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

describe('startRuntime work-item wake switch', () => {
  const withSwitch = (value?: string) =>
    configSchema.parse({
      DATABASE_URL: 'postgres://db',
      REGISTRY_URL: 'http://registry:4001',
      MEMORY_ENGINE_URL: 'http://memory-engine:4002',
      ...(value === undefined ? {} : { WORK_ITEM_WAKES_ENABLED: value }),
    }) as RuntimeConfig;

  /** The startup warnings about WORK_ITEM_WAKES_ENABLED (other warnings are not this switch's). */
  const wakesWarnings = () =>
    vi
      .mocked(logger.warn)
      .mock.calls.filter(
        (c) => (c[0] as { event?: string }).event === 'config.work_item_wakes_invalid',
      );

  it('does not start the work-item wake subscriber when WORK_ITEM_WAKES_ENABLED is false or 0', async () => {
    for (const off of ['false', '0', ' FALSE ']) {
      const runtime = await startRuntime(withSwitch(off), logger);
      expect(createWorkItemWakeSubscriber, off).not.toHaveBeenCalled();
      expect(wakesWarnings(), off).toHaveLength(0);
      await runtime.close();
      vi.clearAllMocks();
    }
  });

  it('keeps the subscriber off for any other value, with one warning at startup', async () => {
    const runtime = await startRuntime(withSwitch('yes'), logger);
    expect(createWorkItemWakeSubscriber).not.toHaveBeenCalled();
    expect(wakesWarnings()).toHaveLength(1);
    expect(wakesWarnings()[0]?.[1]).toContain('WORK_ITEM_WAKES_ENABLED');
    await runtime.close();
  });

  it('starts the work-item wake subscriber, with the caps, unless the switch is false or 0', async () => {
    for (const on of [undefined, '', 'true', '1']) {
      const runtime = await startRuntime(withSwitch(on), logger);
      expect(createWorkItemWakeSubscriber, String(on)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(createWorkItemWakeSubscriber).mock.calls[0]?.[0]).toMatchObject({
        workItemWakeLimits: { maxWakesPerItem: 0, maxWakesPerRecipient: 0, wakeWindowHours: 24 },
      });
      await runtime.close();
      vi.clearAllMocks();
    }
  });

  it('starts every other subscriber either way', async () => {
    const off = await startRuntime(withSwitch('false'), logger);
    const startsOff = fakes.subscriber.start.mock.calls.length;
    await off.close();
    vi.clearAllMocks();
    const on = await startRuntime(withSwitch('true'), logger);
    expect(fakes.subscriber.start.mock.calls.length).toBe(startsOff + 1);
    await on.close();
  });
});

describe('startRuntime sub-agent limits', () => {
  const limitsPassed = () => vi.mocked(createRuntimeActivities).mock.calls[0]?.[0]?.subAgentLimits;

  it('passes the default limits to the activities, so spawn_subagent is offered', async () => {
    const runtime = await startRuntime(config, logger);

    expect(limitsPassed()).toEqual({
      ...{ maxConcurrent: 20, maxDepth: 2, maxTotal: 50, waveWidth: 2 },
    });
    await runtime.close();
  });

  it('passes the SUB_AGENT_MAX_* limits from the environment', async () => {
    const limits = { SUB_AGENT_MAX_CONCURRENT: 5, SUB_AGENT_MAX_DEPTH: 3, SUB_AGENT_MAX_TOTAL: 7 };
    const set = { ...config, ...limits };
    const runtime = await startRuntime(set, logger);

    expect(limitsPassed()).toEqual({
      ...{ maxConcurrent: 5, maxDepth: 3, maxTotal: 7, waveWidth: 2 },
    });
    await runtime.close();
  });
});

describe('startRuntime sub-agent working folders', () => {
  const workspacesPassed = () => vi.mocked(createRuntimeActivities).mock.calls[0]?.[0]?.workspaces;
  const withComputer = (flag: string) =>
    configSchema.parse({
      DATABASE_URL: 'postgres://db',
      REGISTRY_URL: 'http://registry:4001',
      MEMORY_ENGINE_URL: 'http://memory-engine:4002',
      COMPUTER_URL: 'http://computer-runtime:4010',
      NATIVE_DEVELOPMENT: flag,
    }) as RuntimeConfig;

  it('passes no workspaces client while NATIVE_DEVELOPMENT is off', async () => {
    const runtime = await startRuntime(withComputer('false'), logger);

    expect(workspacesPassed()).toBeUndefined();
    await runtime.close();
  });

  it('passes a workspaces client with NATIVE_DEVELOPMENT on and COMPUTER_URL set', async () => {
    const runtime = await startRuntime(withComputer('true'), logger);

    expect(workspacesPassed()).toMatchObject({
      prepare: expect.any(Function),
      finish: expect.any(Function),
    });
    await runtime.close();
  });

  const planRunsPassed = () =>
    (vi.mocked(createRuntimeActivities).mock.calls[0]?.[0] as { planRuns?: object } | undefined)
      ?.planRuns;

  it('passes no plan-run client while NATIVE_DEVELOPMENT is off', async () => {
    const runtime = await startRuntime(withComputer('false'), logger);

    expect(planRunsPassed()).toBeUndefined();
    await runtime.close();
  });

  it('passes a plan-run client with NATIVE_DEVELOPMENT on and COMPUTER_URL set', async () => {
    const runtime = await startRuntime(withComputer('true'), logger);

    expect(planRunsPassed()).toMatchObject({
      repoFacts: expect.any(Function),
      start: expect.any(Function),
    });
    await runtime.close();
  });

  const planRunDepsPassed = () =>
    vi.mocked(createRuntimeActivities).mock.calls[0]?.[0] as
      { planRunMaxMinutes?: number; activityContext?: () => unknown } | undefined;

  it('passes no plan-run budget or activity context while NATIVE_DEVELOPMENT is off', async () => {
    const runtime = await startRuntime(withComputer('false'), logger);

    expect(planRunDepsPassed()?.planRunMaxMinutes).toBeUndefined();
    expect(planRunDepsPassed()?.activityContext).toBeUndefined();
    await runtime.close();
  });

  it('passes PLAN_RUN_MAX_MINUTES and the activity context only when it is called', async () => {
    const config = { ...withComputer('true'), PLAN_RUN_MAX_MINUTES: 45 };
    const runtime = await startRuntime(config, logger);
    const passed = planRunDepsPassed();

    expect(passed?.planRunMaxMinutes).toBe(45);
    expect(Context.current).not.toHaveBeenCalled();
    expect(passed?.activityContext?.()).toBe(fakes.activityContext);
    await runtime.close();
  });
});

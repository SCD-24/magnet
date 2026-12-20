import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPool } from '@magnet/db';
import { createLogger, loadConfig } from '@magnet/service-kit';
import type { HealthServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { parse } from 'yaml';
import { buildServiceList } from '../../../../scripts/dev-all-services.mjs';
import { configSchema as workerConfigSchema } from '../../../../services/agent-worker/src/config.js';
import { start as startWorker } from '../../../../services/agent-worker/src/main.js';
import { startE2E } from '../platform-api/model-e2e-harness.js';
import type { E2EUser, ServiceRole } from '../platform-api/model-e2e-harness.js';
import { createLogCapture } from '../platform-api/model-e2e-guard-harness.js';
import type { LogCapture } from '../platform-api/model-e2e-guard-harness.js';
import { timeSkippingOptions } from '../../../../services/agent-runtime/src/__fixtures__/temporal.js';
import { holdStackLock, rewriteValue } from './core-flow-e2e-db-harness.js';
import { startEdge } from './core-flow-e2e-edge-harness.js';
import type { Closer } from './core-flow-e2e-edge-harness.js';
import type { GuardStub } from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import { openStreamCapture } from './agent-message-e2e-platform-harness.js';
import { preflightRuntime, preflightWorker } from './core-flow-e2e-preflight-harness.js';
import { realStoreEnv } from './core-flow-e2e-store-harness.js';
import { isWiredOut } from './core-flow-e2e-wiring.js';
import { roomHarness } from './core-flow-e2e-rooms-harness.js';
import type { RoomHarness } from './core-flow-e2e-rooms-harness.js';
import type { StreamCapture } from './agent-message-e2e-platform-harness.js';
import {
  loadRuntimeConfig,
  start as startRuntime,
} from '../../../../services/agent-runtime/src/main.js';
import { AGENT_MESSAGE_CURSOR_NAME } from '../../../../services/agent-runtime/src/agent-message-subscriber.js';
import { ROOM_REPLY_CURSOR_NAME } from '../../../../services/agent-runtime/src/room-reply-subscriber.js';
import { AGENT_DELETED_CURSOR_NAME } from '../../../../services/agent-runtime/src/agent-deleted-subscriber.js';
import { CONTROL_CURSOR_NAME } from '../../../../services/agent-runtime/src/control-subscriber.js';
import { CURSOR_NAME } from '../../../../services/agent-runtime/src/subscriber.js';

export const REAL_SERVICES = ['agent-runtime', 'agent-worker'] as const;
export type RealService = (typeof REAL_SERVICES)[number];

export const MANIFEST_PATH = 'deploy/services.yaml';

export {
  COMPUTER_WIRING_KEYS,
  GUARD_WIRING_KEYS,
  isWiredOut,
  ROUTINES_WIRING_KEYS,
} from './core-flow-e2e-wiring.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const REQUIRED_VAR = /\$\{([A-Z0-9_]+):\?/g;
const IN_PROCESS_PORT = '0';
const CURSORS = [
  CURSOR_NAME,
  AGENT_MESSAGE_CURSOR_NAME,
  CONTROL_CURSOR_NAME,
  AGENT_DELETED_CURSOR_NAME,
  ROOM_REPLY_CURSOR_NAME,
];

export interface Targets {
  registry: string;
  gateway: string;
  memory: string;
  temporal: string;
}

export interface DerivedEnv {
  service: string;
  manifest: Record<string, string>;
  env: Record<string, string>;
  rewrites: Record<string, string>;
}

export interface ServiceManifest {
  services: { name: string; ports?: { http?: number; grpc?: number } }[];
}

export function readManifest(): ServiceManifest {
  return parse(readFileSync(`${REPO_ROOT}${MANIFEST_PATH}`, 'utf8')) as ServiceManifest;
}

function grpcPortOf(manifest: ServiceManifest, name: string): string {
  const port = manifest.services.find((svc) => svc.name === name)?.ports?.grpc;
  if (port === undefined) throw new Error(`${MANIFEST_PATH}: ${name} declares no grpc port`);
  return String(port);
}

function dotenvFor(dbUrl: URL): Record<string, string> {
  const raw = readFileSync(`${REPO_ROOT}${MANIFEST_PATH}`, 'utf8');
  const dotenv: Record<string, string> = { POSTGRES_PORT: dbUrl.port };
  for (const match of raw.matchAll(REQUIRED_VAR)) {
    dotenv[match[1] as string] = decodeURIComponent(dbUrl.password);
  }
  return dotenv;
}

export function deriveEnv(
  service: string,
  dbUrl: string,
  targets: Partial<Targets> = {},
  omit: readonly string[] = [],
): DerivedEnv {
  const manifest = readManifest();
  const db = new URL(dbUrl);
  const specs = buildServiceList(manifest, dotenvFor(db), {
    composeDir: `${REPO_ROOT}deploy/compose`,
  });
  const spec = specs.find((s) => s.name === service);
  if (spec === undefined) throw new Error(`${MANIFEST_PATH}: no service ${service}`);
  const temporalPort = /localhost:(\d+)/.exec(spec.env['TEMPORAL_ADDRESS'] ?? '')?.[1];
  const rewrites: Record<string, string | undefined> = {
    [grpcPortOf(manifest, 'agent-registry')]: targets.registry,
    [grpcPortOf(manifest, 'model-gateway')]: targets.gateway,
    [grpcPortOf(manifest, 'memory-engine')]: targets.memory,
    [db.port]: `${db.hostname}:${db.port}`,
    ...(temporalPort === undefined ? {} : { [temporalPort]: targets.temporal }),
  };
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(spec.env)) {
    if (omit.includes(key) || isWiredOut(service, key)) continue;
    env[key] = key === 'PORT' ? IN_PROCESS_PORT : rewriteValue(value, rewrites, db);
  }
  const leftover = Object.entries(env).filter(([, value]) => value.includes('localhost'));
  if ((REAL_SERVICES as readonly string[]).includes(service) && leftover.length > 0) {
    const keys = leftover.map(([key]) => key).join(', ');
    throw new Error(`${service}: ${keys} still name a dev-default localhost endpoint`);
  }
  const shown = Object.fromEntries(
    Object.entries(rewrites).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return { service, manifest: spec.env, env, rewrites: shown };
}

export interface RunningService {
  port: number;
  env: DerivedEnv;
}

export interface RunningServices {
  runtime: RunningService & { logs: LogCapture };
  worker: RunningService;
  workerFatal: unknown[];
  close(): Promise<void>;
}

export interface CoreFlowOptions {
  guard?: GuardStub;
  maxHops?: number;
}

export interface CoreFlow extends RoomHarness {
  guard?: GuardStub;
  e2e: Awaited<ReturnType<typeof startE2E>>;
  baseUrl: string;
  services: RunningServices;
  bootServices(omit?: Partial<Record<RealService, readonly string[]>>): Promise<RunningServices>;
  openStream(user: E2EUser): Promise<StreamCapture>;
  asRole<T>(role: string, userId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T>;
  api(user: E2EUser, method: string, path: string, body?: unknown): Promise<Response>;
  send(user: E2EUser, body: Record<string, unknown>): Promise<Response>;
  close(): Promise<void>;
}

async function closeAll(closers: Closer[]): Promise<void> {
  let first: unknown;
  for (const close of closers.splice(0).reverse()) {
    try {
      await close();
    } catch (error) {
      first ??= error;
    }
  }
  if (first !== undefined) throw first instanceof Error ? first : new Error(String(first));
}

interface Infra {
  dbUrl: string;
  targets: Targets;
  guard?: GuardStub;
  maxHops?: number;
}

function runtimeConfigEnv(env: Record<string, string>, maxHops?: number): Record<string, string> {
  return maxHops === undefined ? env : { ...env, AGENT_MESSAGE_MAX_HOPS: String(maxHops) };
}

async function bootServices(
  infra: Infra,
  omit: Partial<Record<RealService, readonly string[]>> = {},
): Promise<RunningServices> {
  const closers: Closer[] = [];
  const { dbUrl, targets, guard, maxHops } = infra;
  const workerFatal: unknown[] = [];
  try {
    const runtimeEnv = deriveEnv('agent-runtime', dbUrl, targets, omit['agent-runtime']);
    const logs = createLogCapture();
    const logger = createLogger(
      'agent-runtime',
      runtimeEnv.env['LOG_LEVEL'] ?? 'info',
      logs.destination,
    );
    const runtime: HealthServer = await startRuntime(
      loadRuntimeConfig(runtimeConfigEnv(runtimeEnv.env, maxHops), logger),
      logger,
      guard === undefined ? {} : { guard },
    );
    closers.push(() => runtime.close());
    await preflightRuntime(runtime.port, logs);
    const workerEnv = deriveEnv('agent-worker', dbUrl, targets, omit['agent-worker']);
    Object.assign(workerEnv.env, realStoreEnv(process.env));
    const config = loadConfig(workerConfigSchema, workerEnv.env);
    const worker: HealthServer = await startWorker(config, (err) => void workerFatal.push(err));
    closers.push(() => worker.close());
    await preflightWorker(worker.port, config);
    return {
      runtime: { port: runtime.port, env: runtimeEnv, logs },
      worker: { port: worker.port, env: workerEnv },
      workerFatal,
      close: () => closeAll(closers),
    };
  } catch (error) {
    await closeAll(closers).catch(() => undefined);
    throw error;
  }
}

async function seedCursors(admin: pg.Pool): Promise<void> {
  for (const name of CURSORS) {
    await admin.query(
      `INSERT INTO runtime.subscription_cursor (name, last_event_id, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (name) DO UPDATE SET last_event_id = EXCLUDED.last_event_id`,
      [name, ulid()],
    );
  }
}

export async function startCoreFlow(options: CoreFlowOptions = {}): Promise<CoreFlow> {
  const dbUrl = process.env['DATABASE_URL'];
  if (dbUrl === undefined || dbUrl === '') throw new Error('DATABASE_URL is required');
  const closers: Closer[] = [];
  try {
    const admin = createPool(dbUrl);
    closers.push(() => admin.end());
    closers.push(await holdStackLock(admin));
    const testing = await import('@temporalio/testing');
    const temporal =
      await testing.TestWorkflowEnvironment.createTimeSkipping(timeSkippingOptions());
    closers.push(() => temporal.teardown());
    const e2e = await startE2E();
    closers.push(() => e2e.stop());
    await seedCursors(admin);
    const edgeClosers: Closer[] = [];
    closers.push(() => closeAll(edgeClosers));
    const edge = await startEdge(
      e2e,
      {
        platformApi: deriveEnv('platform-api', dbUrl).env['DATABASE_URL'] ?? '',
        eventIngestion: deriveEnv('event-ingestion', dbUrl).env['DATABASE_URL'] ?? '',
        memoryEngine: deriveEnv('memory-engine', dbUrl).env['DATABASE_URL'] ?? '',
      },
      edgeClosers,
    );
    const targets: Targets = {
      registry: e2e.urls.registry.replace('http://', ''),
      gateway: e2e.urls.gateway.replace('http://', ''),
      memory: `127.0.0.1:${String(edge.memory.port)}`,
      temporal: temporal.address,
    };
    const infra: Infra = {
      ...{ dbUrl, targets, ...(options.guard ? { guard: options.guard } : {}) },
      ...(options.maxHops === undefined ? {} : { maxHops: options.maxHops }),
    };
    const services = await bootServices(infra);
    closers.push(() => services.close());
    const sockets: NonNullable<Parameters<typeof openStreamCapture>[2]> = [];
    closers.push(() => Promise.resolve(sockets.forEach((s) => s.close())));
    const asRole: CoreFlow['asRole'] = (role, userId, fn) =>
      e2e.asRole(role as ServiceRole, userId, fn);
    return {
      ...roomHarness({ baseUrl: edge.baseUrl, asRole }),
      e2e,
      ...(options.guard ? { guard: options.guard } : {}),
      baseUrl: edge.baseUrl,
      services,
      bootServices: (omit) => bootServices(infra, omit),
      openStream: (user) =>
        openStreamCapture(edge.http.port, user.authorization.replace(/^Bearer /, ''), sockets),
      asRole,
      api: (user, method, path, body) =>
        fetch(`${edge.baseUrl}${path}`, {
          method,
          headers: { authorization: user.authorization, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      send: (user, body) =>
        fetch(`${edge.baseUrl}/v1/messages`, {
          method: 'POST',
          headers: { authorization: user.authorization, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      close: () => closeAll(closers),
    };
  } catch (error) {
    await closeAll(closers).catch(() => undefined);
    throw error;
  }
}

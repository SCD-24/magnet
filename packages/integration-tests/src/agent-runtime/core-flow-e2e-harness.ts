/*
 * Core chat turn end to end on the real stack (#261). One process, real Postgres (service
 * logins), a Temporal test server and every hop of `POST /v1/messages` -> task -> model call ->
 * `agent.reply` on `/v1/stream`:
 *
 *   - agent-runtime and agent-worker run through their REAL `start(config)` (main.ts), with the
 *     environment taken from deploy/services.yaml via the dev runner's `buildServiceList` and ONLY
 *     host:port values rewritten to the in-process 127.0.0.1 listeners (and the DB login to this
 *     run's Postgres). Nothing the manifest does not set is added; a key dropped from the
 *     manifest therefore leaves the service idle and the preflight below throws, naming it.
 *   - agent-registry, model-gateway, the stub Vault / providers, the verifier and the outbound
 *     guard come from platform-api's model-e2e harness (reused, not copied); memory-engine's
 *     MemoryContext handlers, event-ingestion's `createMessagesHandler` and platform-api's
 *     `createRoutes` + `/v1/stream` hub run in-process on the manifest's service logins.
 *
 * Never imported by production code (excluded from the build).
 */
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

/** The two services started through their real `start(config)`. */
export const REAL_SERVICES = ['agent-runtime', 'agent-worker'] as const;
/** Name of a service started through its real `start(config)`. */
export type RealService = (typeof REAL_SERVICES)[number];

/** Manifest file, relative to the repository root. */
export const MANIFEST_PATH = 'deploy/services.yaml';

/**
 * Manifest keys that point agent-runtime at a real policy-guard over mTLS (dev:all / Compose, #309).
 * The in-process core flow runs no policy-guard and no dev certificates, so the harness leaves
 * them out: the runtime starts with agent messaging disabled, exactly as without them.
 */
export const GUARD_WIRING_KEYS: readonly string[] = [
  'GUARD_URL',
  'RUNTIME_TLS_CERT',
  'RUNTIME_TLS_KEY',
  'RUNTIME_TLS_CA',
  // The tool catalogue (tool-mcp-registry over the same mTLS, #335) is not run in-process either:
  // the runtime starts with the catalogue disabled, as without the key.
  'TOOL_REGISTRY_URL',
];

/**
 * Manifest keys that point agent-runtime and agent-worker at computer-runtime over mTLS. The
 * in-process core flow runs no computer-runtime and no dev certificates, so the harness leaves
 * them out for both services: computer tools are not offered, exactly as without them.
 */
export const COMPUTER_WIRING_KEYS: readonly string[] = [
  'COMPUTER_URL',
  'COMPUTER_TLS_CERT',
  'COMPUTER_TLS_KEY',
  'COMPUTER_TLS_CA',
];

/** Whether the harness leaves `key` out of `service`'s env (it needs a service not run in-process). */
export function isWiredOut(service: string, key: string): boolean {
  return (
    COMPUTER_WIRING_KEYS.includes(key) ||
    (service === 'agent-runtime' && GUARD_WIRING_KEYS.includes(key))
  );
}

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

/** `host:port` of the in-process listeners the manifest's localhost endpoints are rewritten to. */
export interface Targets {
  registry: string;
  gateway: string;
  memory: string;
  temporal: string;
  /** Object store (MinIO) agent-worker checkpoints large tool results to; defaults to loopback. */
  objectStore?: string;
}

/** One service's environment: what the manifest yields and what the service is started with. */
export interface DerivedEnv {
  service: string;
  /** `buildServiceList` output over deploy/services.yaml (localhost endpoints). */
  manifest: Record<string, string>;
  /** `manifest` with only host:port values rewritten (and `omit`ted keys removed). */
  env: Record<string, string>;
  /** The host:port rewrite applied, by manifest port. */
  rewrites: Record<string, string>;
}

/** Parsed deploy/services.yaml (the part this harness reads). */
export interface ServiceManifest {
  services: { name: string; ports?: { http?: number; grpc?: number } }[];
}

/** Read deploy/services.yaml. */
export function readManifest(): ServiceManifest {
  return parse(readFileSync(`${REPO_ROOT}${MANIFEST_PATH}`, 'utf8')) as ServiceManifest;
}

function grpcPortOf(manifest: ServiceManifest, name: string): string {
  const port = manifest.services.find((svc) => svc.name === name)?.ports?.grpc;
  if (port === undefined) throw new Error(`${MANIFEST_PATH}: ${name} declares no grpc port`);
  return String(port);
}

/** The `.env` values the manifest's `${VAR:?}` references need: the run's DB password / port. */
function dotenvFor(dbUrl: URL): Record<string, string> {
  const raw = readFileSync(`${REPO_ROOT}${MANIFEST_PATH}`, 'utf8');
  const dotenv: Record<string, string> = { POSTGRES_PORT: dbUrl.port };
  for (const match of raw.matchAll(REQUIRED_VAR)) {
    dotenv[match[1] as string] = decodeURIComponent(dbUrl.password);
  }
  return dotenv;
}

/**
 * The environment of one manifest service for this run: `buildServiceList` over
 * deploy/services.yaml, then ONLY host:port values rewritten (the service's own PORT to an
 * ephemeral port, localhost endpoints to the in-process listeners, the DB host to this run's
 * Postgres). A real service whose value still names a localhost endpoint afterwards throws.
 * @param service - manifest service name.
 * @param dbUrl - this run's DATABASE_URL (supplies host, port and the shared login password).
 * @param targets - in-process listeners; absent ones leave their localhost endpoints in place.
 * @param omit - keys to drop from the derived env (regression self-test). agent-runtime's
 *   GUARD_WIRING_KEYS and both services' COMPUTER_WIRING_KEYS are always dropped.
 */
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
  // Only oversized checkpoints reach the object store, which the core flow never produces and
  // the S3 client does not dial at startup: point it at loopback rather than start a MinIO.
  const storePort = /localhost:(\d+)/.exec(spec.env['SHARED_FILES_S3_ENDPOINT'] ?? '')?.[1];
  const rewrites: Record<string, string | undefined> = {
    [grpcPortOf(manifest, 'agent-registry')]: targets.registry,
    [grpcPortOf(manifest, 'model-gateway')]: targets.gateway,
    [grpcPortOf(manifest, 'memory-engine')]: targets.memory,
    [db.port]: `${db.hostname}:${db.port}`,
    ...(temporalPort === undefined ? {} : { [temporalPort]: targets.temporal }),
    ...(storePort === undefined
      ? {}
      : { [storePort]: targets.objectStore ?? `127.0.0.1:${storePort}` }),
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

/** A service started through its real `start(config)`. */
export interface RunningService {
  port: number;
  env: DerivedEnv;
}

/** The two real services, started and past the preflight. */
export interface RunningServices {
  runtime: RunningService & { logs: LogCapture };
  worker: RunningService;
  /** Errors the agent-worker reported after startup (its `onFatal`). */
  workerFatal: unknown[];
  close(): Promise<void>;
}

/** Opt-ins of {@link startCoreFlow}. */
export interface CoreFlowOptions {
  /**
   * Policy Guard stand-in handed to the real agent-runtime (the manifest's GUARD_URL and mTLS keys
   * stay out of its env): `send_agent_message` is then on. Absent, agent messaging is off.
   */
  guard?: GuardStub;
}

/** The whole core-flow stack. */
export interface CoreFlow extends RoomHarness {
  /** The guard stand-in the runtime was started with, when the stack was started with one. */
  guard?: GuardStub;
  /** Platform-api model e2e harness (registry, gateway, stub Vault / providers, guard). */
  e2e: Awaited<ReturnType<typeof startE2E>>;
  /** Base URL serving platform-api routes, `POST /v1/messages` and `/v1/stream`. */
  baseUrl: string;
  /** The running agent-runtime and agent-worker. */
  services: RunningServices;
  /** Start another runtime + worker pair (preflight included); the caller closes it. */
  bootServices(omit?: Partial<Record<RealService, readonly string[]>>): Promise<RunningServices>;
  /** Open `/v1/stream` as `user` and wait for `ready`. */
  openStream(user: E2EUser): Promise<StreamCapture>;
  /** Run `fn` in a transaction as a service role, with the user's tenant context set. */
  asRole<T>(role: string, userId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T>;
  /** Call a platform-api route (the manifest-login pool, incl. rooms) as `user`. */
  api(user: E2EUser, method: string, path: string, body?: unknown): Promise<Response>;
  /** POST /v1/messages as `user`. */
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
}

async function bootServices(
  infra: Infra,
  omit: Partial<Record<RealService, readonly string[]>> = {},
): Promise<RunningServices> {
  const closers: Closer[] = [];
  const { dbUrl, targets, guard } = infra;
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
      loadRuntimeConfig(runtimeEnv.env, logger),
      logger,
      guard === undefined ? {} : { guard },
    );
    closers.push(() => runtime.close());
    await preflightRuntime(runtime.port, logs);
    const workerEnv = deriveEnv('agent-worker', dbUrl, targets, omit['agent-worker']);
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

/** Seed the router cursors at "now" so the real runtime never replays other tests' history. */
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

/**
 * Boot the whole core-flow stack and run the preflight on the real agent-runtime and
 * agent-worker. Needs DATABASE_URL (a migrated Postgres whose service logins share the
 * DATABASE_URL password, as in CI) and TEMPORAL_TEST_SERVER.
 * @param options - opt-ins; `guard` turns agent messaging on with a Policy Guard stand-in.
 * @throws Error naming the missing key when a real service came up idle.
 */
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
    const infra: Infra = { dbUrl, targets, ...(options.guard ? { guard: options.guard } : {}) };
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

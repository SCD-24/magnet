/**
 * Test harness of the computer settings and placement end-to-end tests (issue #223): the real
 * platform-api routes and desktop stream gateway over real Postgres and a real agent-registry,
 * talking gRPC to a recording Computer Runtime stub. The stub owns the settings the way the Rust
 * runtime does (compare-and-set on the version, ABORTED `version_conflict`) and resolves the VM of
 * an agent from its own stored settings, so the tests can prove that the caller never names one.
 *
 * Needs a Postgres reachable at `DATABASE_URL`; it is migrated on start. The pools run as the
 * existing `registry_service` and `platform_api_computer` roles (via `SET ROLE`).
 */
import type { ConnectRouter } from '@connectrpc/connect';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createPool, migrate } from '@magnet/db';
import { Agents, Computer, ControlLock, VmKind, VmState } from '@magnet/guard-proto';
import {
  createGrpcClient,
  createLogger,
  startGrpcServer,
  startHttpServer,
} from '@magnet/service-kit';
import type { GrpcServer, HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { vi } from 'vitest';
import { WebSocket } from 'ws';
import { registerAgents } from '../../../../services/agent-registry/src/agents.js';
import type { TicketClaims } from '../../../../services/platform-api/src/computer.js';
import { createComputerStream } from '../../../../services/platform-api/src/computer-stream.js';
import { createRoutes } from '../../../../services/platform-api/src/routes.js';
import {
  insertAgentPair,
  stubDirectory,
  stubVerifier,
} from '../../../../services/platform-api/src/test-helpers.js';

import type { ComputerRpc, Settings } from './computer-settings-stub.js';
import { ALLOWED, plain, STEP_UP_SUFFIX, STUB_LIMITS } from './computer-settings-stub.js';
import { stepUpVerifier } from './computer-settings-stub.js';

/** Which of the two seeded users makes a request: `u` owns the agents, `v` is a stranger. */
export type Caller = 'u' | 'v';

export type { ComputerRpc } from './computer-settings-stub.js';

/** One request the Computer stub received: the RPC and the message fields as sent. */
export interface StubCall {
  rpc: ComputerRpc;
  req: Record<string, unknown>;
}

/** Outcome of a desktop stream upgrade attempt. */
export interface StreamAttempt {
  /** 101 when the gateway admitted the viewer, else the HTTP status it refused with. */
  status: number;
  /** The `code` of a refusal body. */
  code?: string;
  /** The `Retry-After` header of a refusal. */
  retryAfter?: string;
}

/** A running platform-api over real Postgres, a real registry and a recording Computer stub. */
export interface ComputerSettingsHarness {
  /** `http://127.0.0.1:<port>`. */
  base: string;
  /** User who owns `agentU1` and `agentU2`. */
  userU: string;
  /** User who owns `agentV`. */
  userV: string;
  agentU1: string;
  agentU2: string;
  agentV: string;
  /** Every request the Computer stub received since the last {@link reset}. */
  calls: StubCall[];
  /** Forget recorded calls, saved settings, running VMs and failure switches. */
  reset(): void;
  /** Make the stub answer `rpc` with an error until {@link reset}. */
  failRpc(rpc: ComputerRpc, code?: Code): void;
  /** Keep the registry bound but make its Agents service answer UNAVAILABLE (until closed). */
  failRegistry(): void;
  /** Agent ids the stub reports on the shared computer (until {@link reset}). */
  setSharedAgents(agentIds: string[]): void;
  /** GET the caller's shared computer status. */
  sharedStatus(user: Caller): Promise<Response>;
  /** The VM the stub currently resolves for an agent, from the settings it stores. */
  vmOf(user: Caller, agentId: string): string;
  /** Fields of recorded requests that go beyond what each RPC may carry from a caller. */
  unexpectedFields(): string[];
  getSettings(user: Caller, agentId: string): Promise<Response>;
  /** PUT settings; a string body as is, else JSON. `stepUpAge`: a step-up that many seconds old. */
  putSettings(user: Caller, agentId: string, body: unknown, stepUpAge?: number): Promise<Response>;
  /** POST a restart; a string body is sent as is, anything else as JSON, none sends no body. */
  restart(user: Caller, agentId: string, body?: unknown): Promise<Response>;
  /** POST a view ticket. */
  ticket(user: Caller, agentId: string): Promise<Response>;
  /** GET the computer status. */
  status(user: Caller, agentId: string): Promise<Response>;
  /** Try to open the desktop stream with a ticket and report whether it was admitted. */
  openStream(user: Caller, ticket: string, agentId: string): Promise<StreamAttempt>;
  /** The claims a ticket carries (unverified). */
  decodeTicket(ticket: string): TicketClaims;
  /** Stop the servers and close the pools. */
  close(): Promise<void>;
}

const ROLE_REGISTRY = 'registry_service';
const ROLE_COMPUTER = 'platform_api_computer';
const TICKET_SECRET = 'computer-settings-harness-secret';
const HTTP_SWITCHING = 101;
const POLL_MS = 60_000;
const DEFAULTS: Settings = {
  isolated: false,
  sharedEnabled: false,
  rootEnabled: false,
  version: 0,
};
/** State of the recording Computer Runtime stub. */
function createStubState() {
  const settings = new Map<string, Settings>();
  const running = new Set<string>();
  const failures = new Map<ComputerRpc, Code>();
  const calls: StubCall[] = [];
  const sharedAgents: string[] = [];
  const settingsOf = (u: string, a: string): Settings => settings.get(`${u}/${a}`) ?? DEFAULTS;
  return {
    settings,
    running,
    failures,
    calls,
    sharedAgents,
    settingsOf,
    vmOf: (u: string, a: string): string =>
      settingsOf(u, a).isolated ? `vm-isolated-${a}` : `vm-shared-${u}`,
    /** Record a request, then fail it when the switch for its RPC is on. */
    enter(rpc: ComputerRpc, req: object): void {
      calls.push({ rpc, req: plain(req) });
      const code = failures.get(rpc);
      if (code !== undefined) throw new ConnectError('injected failure', code);
    },
  };
}

type StubState = ReturnType<typeof createStubState>;

/** The Computer service: settings owned here, VM resolved from them, every request recorded. */
function computerRoutes(state: StubState): (router: ConnectRouter) => void {
  return (router) => {
    router.service(Computer, {
      getComputerSettings(req) {
        state.enter('getComputerSettings', req);
        return { ...state.settingsOf(req.userId, req.agentId), ...STUB_LIMITS };
      },
      updateComputerSettings(req) {
        state.enter('updateComputerSettings', req);
        const current = state.settingsOf(req.userId, req.agentId);
        if (current.version !== req.expectedVersion) {
          throw new ConnectError('version_conflict', Code.Aborted);
        }
        const next = {
          isolated: req.isolated,
          sharedEnabled: req.sharedEnabled,
          rootEnabled: req.rootEnabled,
          version: current.version + 1,
          vcpus: req.vcpus,
          memMib: req.memMib,
          workspaceGib: req.workspaceGib,
        };
        state.settings.set(`${req.userId}/${req.agentId}`, next);
        return { ...next, ...STUB_LIMITS };
      },
      restartToApply(req) {
        state.enter('restartToApply', req);
        return { vmId: state.vmOf(req.userId, req.agentId), state: VmState.STARTING, version: 2 };
      },
      ensureRunning(req) {
        state.enter('ensureRunning', req);
        const vmId = state.vmOf(req.userId, req.agentId);
        state.running.add(vmId);
        return { vmId, state: VmState.RUNNING, version: 1, etaSeconds: 0 };
      },
      getStatus(req) {
        state.enter('getStatus', req);
        const vmId = state.vmOf(req.userId, req.agentId);
        if (!state.running.has(vmId)) throw new ConnectError('no vm', Code.NotFound);
        const s = state.settingsOf(req.userId, req.agentId);
        return {
          ...{ vmId, userId: req.userId, agentId: req.agentId, version: 1, etaSeconds: 0 },
          ...{ kind: s.isolated ? VmKind.ISOLATED : VmKind.SHARED, state: VmState.RUNNING },
          ...{ sharedEnabled: !s.isolated || s.sharedEnabled, lock: ControlLock.AGENT },
        };
      },
      getControl(req) {
        state.enter('getControl', req);
        return { agentId: req.agentId, lock: ControlLock.AGENT, lockVersion: 0 };
      },
      getSharedComputer(req) {
        state.enter('getSharedComputer', req);
        return {
          ...{ exists: true, vmId: `vm-shared-${req.userId}`, state: VmState.RUNNING, version: 3 },
          ...{ agentIds: state.sharedAgents, programsRunning: false, rootAgentIds: [] },
        };
      },
      async *openStream(requests) {
        const incoming = requests[Symbol.asyncIterator]();
        const first = await incoming.next();
        if (first.done !== true) state.enter('openStream', first.value);
        yield { data: Buffer.from('FRAME') };
        let next = await incoming.next();
        while (next.done !== true) next = await incoming.next();
      },
    });
  };
}

/** Wrap every handler of a service so it throws UNAVAILABLE while `down()` holds. */
function gateHandlers<T extends object>(impl: T, down: () => boolean): T {
  const gated: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(impl)) {
    gated[name] = (...args: unknown[]): unknown => {
      if (down()) throw new ConnectError('registry down', Code.Unavailable);
      return (fn as (...a: unknown[]) => unknown)(...args);
    };
  }
  return gated as T;
}

/**
 * A router whose registered services fail while `down()` holds. Only `service(def, impl)` is
 * gated (registerAgents makes one such call); `rpc` and service options are not forwarded.
 */
function gateRouter(router: ConnectRouter, down: () => boolean): ConnectRouter {
  const service = ((def: never, impl: object) =>
    router.service(def, gateHandlers(impl, down) as never)) as ConnectRouter['service'];
  return { ...router, service };
}

/** Read a refused upgrade's JSON body and headers. */
function refusal(ws: WebSocket): Promise<StreamAttempt> {
  return new Promise((resolve) => {
    ws.once('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (d: Buffer) => (body += d.toString()));
      res.on('end', () => {
        const retryAfter = res.headers['retry-after'];
        const code = (JSON.parse(body) as { code?: string }).code;
        resolve({
          status: res.statusCode ?? 0,
          ...(code === undefined ? {} : { code }),
          ...(retryAfter === undefined ? {} : { retryAfter }),
        });
      });
    });
    ws.once('error', () => undefined);
  });
}

/**
 * Start the settings harness.
 * @param databaseUrl - Postgres connection string; migrated before use.
 */
export async function startComputerSettingsHarness(
  databaseUrl: string,
): Promise<ComputerSettingsHarness> {
  await migrate(databaseUrl);
  const logger = createLogger('test', 'silent');
  const admin = createPool(databaseUrl);
  const registryPool = createPool(databaseUrl);
  registryPool.on('connect', (c) => void c.query(`SET ROLE ${ROLE_REGISTRY}`));
  const apiPool = createPool(databaseUrl);
  apiPool.on('connect', (c) => void c.query(`SET ROLE ${ROLE_COMPUTER}`));
  const pools: pg.Pool[] = [admin, registryPool, apiPool];
  const userU = ulid();
  const userV = ulid();
  const pairU = await insertAgentPair(admin, userU);
  const pairV = await insertAgentPair(admin, userV);

  const state = createStubState();
  // Plaintext gRPC stubs without peer identity: dev-only opt-in until close().
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
  const computerServer = await startGrpcServer({
    ...{ service: 'computer-stub', port: 0, host: '127.0.0.1', logger },
    routes: computerRoutes(state),
  });
  let registryDown = false;
  const registry: GrpcServer = await startGrpcServer({
    ...{ service: 'agent-registry-test', port: 0, host: '127.0.0.1', logger },
    routes: (r) =>
      registerAgents(
        gateRouter(r, () => registryDown),
        registryPool,
      ),
  });
  const agents = createGrpcClient(Agents, { baseUrl: `http://127.0.0.1:${registry.port}` });
  const computer: Client<typeof Computer> = createGrpcClient(Computer, {
    baseUrl: `http://127.0.0.1:${computerServer.port}`,
  });
  const userDirectory = stubDirectory({ u: userU, v: userV });
  const stream = createComputerStream({
    ...{ verifier: stubVerifier, userDirectory, agents, computer, logger },
    ticketSecret: TICKET_SECRET,
    pool: apiPool,
    pollIntervalMs: POLL_MS,
  });
  const server: HttpServer = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger,
    handler: createRoutes({
      ...{ verifier: stepUpVerifier, userDirectory, agents, computer },
      computerTicketSecret: TICKET_SECRET,
      pool: apiPool,
      webOrigin: 'https://app.example',
    }),
    onUpgrade: (...args) => stream.onUpgrade(...args),
  });
  const base = `http://127.0.0.1:${server.port}`;
  const owners: Record<Caller, string> = { u: userU, v: userV };

  const send = (method: string, path: string, who: string, body?: unknown): Promise<Response> =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer good-${who}`, 'content-type': 'application/json' },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });

  return {
    base,
    userU,
    userV,
    agentU1: pairU.senderAgentId,
    agentU2: pairU.recipientAgentId,
    agentV: pairV.senderAgentId,
    calls: state.calls,
    reset() {
      state.calls.length = 0;
      state.settings.clear();
      state.running.clear();
      state.failures.clear();
      state.sharedAgents.length = 0;
    },
    setSharedAgents: (ids) => void state.sharedAgents.splice(0, Infinity, ...ids),
    sharedStatus: (user) => send('GET', '/v1/computer', user),
    failRpc: (rpc, code = Code.Internal) => void state.failures.set(rpc, code),
    failRegistry() {
      registryDown = true;
    },
    vmOf: (user, agentId) => state.vmOf(owners[user], agentId),
    unexpectedFields: () =>
      state.calls.flatMap((c) =>
        Object.keys(c.req)
          .filter((k) => !ALLOWED[c.rpc].includes(k))
          .map((k) => `${c.rpc}.${k}`),
      ),
    getSettings: (user, agentId) => send('GET', `/v1/agents/${agentId}/computer/settings`, user),
    putSettings: (user, agentId, body, stepUpAge) => {
      const at = Math.floor(Date.now() / 1000) - (stepUpAge ?? 0);
      const who = stepUpAge === undefined ? user : `${user}${STEP_UP_SUFFIX}${at}`;
      return send('PUT', `/v1/agents/${agentId}/computer/settings`, who, body);
    },
    restart: (user, agentId, body) =>
      send('POST', `/v1/agents/${agentId}/computer/restart`, user, body),
    ticket: (user, agentId) => send('POST', `/v1/agents/${agentId}/computer/view-ticket`, user),
    status: (user, agentId) => send('GET', `/v1/agents/${agentId}/computer`, user),
    async openStream(user, ticket, agentId) {
      const query = `ticket=${encodeURIComponent(ticket)}&agent=${agentId}`;
      const url = `ws://127.0.0.1:${server.port}/v1/computer/stream?${query}`;
      const ws = new WebSocket(url, ['binary', `bearer.good-${user}`]);
      const refused = refusal(ws);
      const admitted = new Promise<StreamAttempt>((resolve) => {
        ws.once('open', () => {
          ws.once('close', () => resolve({ status: HTTP_SWITCHING }));
          ws.terminate();
        });
      });
      return Promise.race([refused, admitted]);
    },
    decodeTicket: (ticket) =>
      JSON.parse(Buffer.from(ticket.split('.')[0] ?? '', 'base64url').toString('utf8')),
    async close() {
      await stream.close();
      await server.close();
      await Promise.all([registry.close(), computerServer.close()]);
      await Promise.all(pools.map((p) => p.end()));
      vi.unstubAllEnvs();
    },
  };
}

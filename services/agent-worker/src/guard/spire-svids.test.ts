import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, createRouterTransport } from '@connectrpc/connect';
import type { ConnectRouter, HandlerContext } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import {
  DelegatedIdentity,
  SubscribeToX509SVIDsResponseSchema,
  X509SVIDSchema,
  X509SVIDWithKeySchema,
} from '@magnet/guard-proto';
import type {
  SubscribeToX509SVIDsRequest,
  SubscribeToX509SVIDsResponse,
} from '@magnet/guard-proto';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import { ApplicationFailure } from '@temporalio/activity';
import { execFileSync } from 'node:child_process';
import { X509Certificate, createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http2';
import type { Http2Server, ServerHttp2Session } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../config.js';
import { createSpireAgentGuardClients } from './client.js';
import type { GuardClient, GuardClientOptions, ProposeInput } from './client.js';
import {
  RECONNECT_INITIAL_MS,
  SVID_WAIT_TIMEOUT_MS,
  createSpireSvidSource,
  spireAdminTransport,
} from './spire-svids.js';
import type { SvidSource } from './spire-svids.js';

const A = '01HZ0000000000000000000000';
const B = '01HZ0000000000000000000001';
/** Validity of the generated test SVIDs, in days. */
const TEST_CERT_DAYS = '1';

interface TestSvid {
  der: Uint8Array;
  keyDer: Uint8Array;
  certPem: string;
  keyPem: string;
}

let dir = '';
let svid1: TestSvid;
let svid2: TestSvid;
const sources: SvidSource[] = [];
let httpServer: Http2Server | undefined;
const sessions: ServerHttp2Session[] = [];

/** A real self-signed X.509 SVID for agent A (SAN spiffe://magnet.local/agent/A), as SPIRE sends it. */
function mintSvid(name: string): TestSvid {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const keyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const keyFile = join(dir, `${name}.key`);
  writeFileSync(keyFile, keyPem);
  const certPem = execFileSync('openssl', [
    ...['req', '-x509', '-key', keyFile, '-subj', '/O=SPIRE', '-days', TEST_CERT_DAYS],
    ...['-addext', `subjectAltName=URI:spiffe://magnet.local/agent/${A}`],
  ]).toString();
  const der = new Uint8Array(new X509Certificate(certPem).raw);
  const keyDer = new Uint8Array(privateKey.export({ format: 'der', type: 'pkcs8' }));
  return { der, keyDer, certPem, keyPem };
}

function response(svid: TestSvid | undefined, agentId = A): SubscribeToX509SVIDsResponse {
  if (svid === undefined) return create(SubscribeToX509SVIDsResponseSchema, {});
  const x509Svid = create(X509SVIDSchema, {
    certChain: [svid.der],
    id: { trustDomain: 'magnet.local', path: `/agent/${agentId}` },
    expiresAt: 1n,
  });
  const withKey = create(X509SVIDWithKeySchema, { x509Svid, x509SvidKey: svid.keyDer });
  return create(SubscribeToX509SVIDsResponseSchema, { x509Svids: [withKey] });
}

type Stream = (
  req: SubscribeToX509SVIDsRequest,
  ctx: HandlerContext,
) => AsyncIterable<SubscribeToX509SVIDsResponse>;

function routes(stream: Stream) {
  return (router: ConnectRouter) =>
    router.service(DelegatedIdentity, { subscribeToX509SVIDs: stream });
}

/** Resolves when the request is cancelled: the agent keeps a subscription open. */
function untilAborted(ctx: HandlerContext): Promise<void> {
  return new Promise((resolve) => ctx.signal.addEventListener('abort', () => resolve()));
}

function fakeLogger(): {
  logger: Logger;
  events: string[];
  next: (event: string) => Promise<void>;
} {
  const events: string[] = [];
  const waiting = new Map<string, () => void>();
  const record = (fields: { event?: string }) => {
    const event = fields.event ?? '';
    events.push(event);
    waiting.get(event)?.();
  };
  const logger = { info: vi.fn(record), warn: vi.fn(record), error: vi.fn(record) };
  const next = (event: string) => new Promise<void>((resolve) => waiting.set(event, resolve));
  return { logger: logger as unknown as Logger, events, next };
}

function source(stream: Stream, logger = fakeLogger().logger): SvidSource {
  const s = createSpireSvidSource({ transport: createRouterTransport(routes(stream)), logger });
  sources.push(s);
  return s;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'spire-svid-test-'));
  svid1 = mintSvid('one');
  svid2 = mintSvid('two');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

afterEach(async () => {
  for (const s of sources.splice(0)) s.close();
  vi.useRealTimers();
  // The client keeps its HTTP/2 session open; close() waits for open sessions.
  for (const session of sessions.splice(0)) session.destroy();
  await new Promise<void>((resolve) =>
    httpServer ? httpServer.close(() => resolve()) : resolve(),
  );
  httpServer = undefined;
});

describe('createSpireSvidSource', () => {
  it('subscribes by the agent selector and returns the SVID as PEM', async () => {
    const seen: SubscribeToX509SVIDsRequest[] = [];
    const s = source(async function* (req, ctx) {
      seen.push(req);
      yield response(svid1);
      await untilAborted(ctx);
    });
    const got = await s.svidFor(A);
    expect(seen[0]?.selectors.map(({ type, value }) => ({ type, value }))).toEqual([
      { type: 'magnet', value: `agent:${A}` },
    ]);
    expect(got.cert).toBe(svid1.certPem);
    expect(createPrivateKey(got.key).export({ format: 'pem', type: 'pkcs8' })).toBe(svid1.keyPem);
    expect(got.spiffeId).toBe(`spiffe://magnet.local/agent/${A}`);
  });

  it('replaces the cached SVID when a rotated one arrives on the stream', async () => {
    const { logger, next } = fakeLogger();
    let rotate: () => void = () => undefined;
    const rotated = new Promise<void>((resolve) => (rotate = resolve));
    const s = source(async function* (_req, ctx) {
      yield response(svid1);
      await rotated;
      yield response(svid2);
      await untilAborted(ctx);
    }, logger);
    expect((await s.svidFor(A)).cert).toBe(svid1.certPem);
    const updated = next('spire.svid.updated');
    rotate();
    await updated;
    expect((await s.svidFor(A)).cert).toBe(svid2.certPem);
  });

  it('fails with a typed MissingAgentSvid error when no SVID arrives in time', async () => {
    vi.useFakeTimers();
    const s = source(async function* (_req, ctx) {
      yield response(undefined);
      await untilAborted(ctx);
    });
    const pending = s.svidFor(A);
    const failure = expect(pending).rejects.toSatisfy(
      (err) =>
        err instanceof ApplicationFailure && err.type === WORKER_FAILURE_TYPES.missingAgentSvid,
    );
    await vi.advanceTimersByTimeAsync(SVID_WAIT_TIMEOUT_MS);
    await failure;
  });

  it('ignores an SVID issued for another agent', async () => {
    vi.useFakeTimers();
    const s = source(async function* (_req, ctx) {
      yield response(svid1, B);
      await untilAborted(ctx);
    });
    const failure = expect(s.svidFor(A)).rejects.toThrow(/not issued/);
    await vi.advanceTimersByTimeAsync(SVID_WAIT_TIMEOUT_MS);
    await failure;
  });

  it('reconnects with backoff after a stream error', async () => {
    vi.useFakeTimers();
    const { logger, events, next } = fakeLogger();
    let calls = 0;
    const s = source(async function* (_req, ctx) {
      calls += 1;
      if (calls === 1) throw new ConnectError('agent restarting', Code.Unavailable);
      yield response(svid1);
      await untilAborted(ctx);
    }, logger);
    const errored = next('spire.svid.stream_error');
    const pending = s.svidFor(A);
    await errored;
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(RECONNECT_INITIAL_MS);
    expect((await pending).cert).toBe(svid1.certPem);
    expect(calls).toBe(2);
    expect(events).toContain('spire.svid.stream_error');
  });

  it('streams over the spire-agent admin unix socket', async () => {
    const socket = join(dir, 'admin.sock');
    const stream: Stream = async function* (_req, ctx) {
      yield response(svid1);
      await untilAborted(ctx);
    };
    httpServer = createServer(connectNodeAdapter({ routes: routes(stream) }));
    httpServer.on('session', (session) => sessions.push(session));
    await new Promise<void>((resolve) => httpServer?.listen(socket, resolve));
    const s = createSpireSvidSource({
      transport: spireAdminTransport(socket),
      logger: fakeLogger().logger,
    });
    sources.push(s);
    expect((await s.svidFor(A)).cert).toBe(svid1.certPem);
  });
});

describe('createSpireAgentGuardClients', () => {
  const input = { requestId: 'r' } as ProposeInput;

  function setup(stream: Stream, logger?: Logger) {
    const made: GuardClientOptions[] = [];
    const create = (o: GuardClientOptions): GuardClient => {
      made.push(o);
      return {
        proposeAction: () => Promise.resolve({} as never),
        closeSecretWindows: () => Promise.resolve(0),
        getGateMode: () => Promise.resolve('enforce'),
      };
    };
    const svids = source(stream, logger);
    const f = createSpireAgentGuardClients({ url: 'https://g', ca: 'ca', svids, create });
    return { f, made };
  }

  it("presents the acting agent's SPIRE SVID and reuses the client while it is current", async () => {
    const { f, made } = setup(async function* (_req, ctx) {
      yield response(svid1);
      await untilAborted(ctx);
    });
    expect(f(A)).toBe(f(A));
    await f(A).proposeAction(input);
    await f(A).proposeAction(input);
    expect(made).toHaveLength(1);
    expect(made[0]?.url).toBe('https://g');
    expect(made[0]?.tls?.cert).toBe(svid1.certPem);
    expect(made[0]?.tls?.ca).toBe('ca');
  });

  it('reads the gate mode with the same SVID-backed client', async () => {
    const { f, made } = setup(async function* (_req, ctx) {
      yield response(svid1);
      await untilAborted(ctx);
    });
    await f(A).proposeAction(input);
    expect(await f(A).getGateMode()).toBe('enforce');
    expect(made).toHaveLength(1);
  });

  it('builds a new client with the rotated SVID', async () => {
    const { logger, next } = fakeLogger();
    const first = next('spire.svid.updated');
    let rotate: () => void = () => undefined;
    const rotated = new Promise<void>((resolve) => (rotate = resolve));
    const { f, made } = setup(async function* (_req, ctx) {
      yield response(svid1);
      await rotated;
      yield response(svid2);
      await untilAborted(ctx);
    }, logger);
    await f(A).proposeAction(input);
    await first;
    const second = next('spire.svid.updated');
    rotate();
    await second;
    await f(A).proposeAction(input);
    expect(made.map((o) => o.tls?.cert)).toEqual([svid1.certPem, svid2.certPem]);
  });

  it('rejects non-ULID ids before subscribing', () => {
    const { f } = setup(async function* () {
      yield response(svid1);
    });
    expect(() => f('../etc/passwd')).toThrow(/invalid agent id/);
  });
});

describe('SPIRE_AGENT_ADMIN_SOCKET config', () => {
  const base = { GUARD_URL: 'https://guard', GUARD_TLS_CA: '/ca.crt' };
  const socket = '/run/spire/agent/admin/admin.sock';

  it('selects the SPIRE source with GUARD_URL and GUARD_TLS_CA', () => {
    const cfg = configSchema.parse({ ...base, SPIRE_AGENT_ADMIN_SOCKET: socket });
    expect(cfg.SPIRE_AGENT_ADMIN_SOCKET).toBe(socket);
  });

  it('rejects the socket without GUARD_URL and GUARD_TLS_CA', () => {
    expect(configSchema.safeParse({ SPIRE_AGENT_ADMIN_SOCKET: socket }).success).toBe(false);
  });

  it('rejects both per-agent SVID sources at once', () => {
    const env = { ...base, SPIRE_AGENT_ADMIN_SOCKET: socket, GUARD_TLS_DIR: '/d' };
    expect(configSchema.safeParse(env).success).toBe(false);
  });
});

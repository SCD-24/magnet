import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '@magnet/service-kit';
import { ROUTINE_ACTIONS_PATH } from './agent-routines.js';
import { configSchema } from './config.js';
import { assertGuardWired, optionalDeps, start, startFull } from './main.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

const fullModeEnv = {
  PORT: 0,
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgres://unused@127.0.0.1:1/magnet',
  OIDC_ISSUER: 'http://issuer.test/realms/magnet',
  OIDC_AUDIENCE: 'magnet-api',
  REGISTRY_URL: 'http://registry.test:4101',
  WEB_ORIGIN: 'http://localhost:5173',
} as const;
const guardTrio = { GUARD_TLS_CERT: 'cert.pem', GUARD_TLS_KEY: 'key.pem', GUARD_TLS_CA: 'ca.pem' };

describe('platform-api', () => {
  it('passes NATIVE_DEVELOPMENT through optionalDeps, off by default', () => {
    expect(optionalDeps(configSchema.parse({})).nativeDevelopment).toBe(false);
    expect(optionalDeps(configSchema.parse({ NATIVE_DEVELOPMENT: 'true' })).nativeDevelopment).toBe(
      true,
    );
  });

  it('serves /healthz and 404s unknown paths', async () => {
    const handle = await start({ PORT: 0, LOG_LEVEL: 'silent' });
    try {
      const ok = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ status: 'ok', service: 'platform-api' });
      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.close();
    }
  });
});

describe('guard wiring', () => {
  it('refuses to start full mode with the GUARD_TLS_* trio and no GUARD_URL', () => {
    expect(() => start({ ...fullModeEnv, ...guardTrio })).toThrow(/GUARD_URL/);
  });

  it('accepts the trio together with GUARD_URL', () => {
    const logger = createLogger('platform-api', 'silent');
    const error = vi.spyOn(logger, 'error');
    const config = {
      PORT: 0,
      LOG_LEVEL: 'silent',
      ...guardTrio,
      GUARD_URL: 'https://policy-guard:4201',
    };
    expect(() => assertGuardWired(config, logger)).not.toThrow();
    expect(error).not.toHaveBeenCalled();
  });

  it('logs guard.disabled and does not throw when neither GUARD_URL nor the trio is set', () => {
    const logger = createLogger('platform-api', 'silent');
    const error = vi.spyOn(logger, 'error');
    expect(() => assertGuardWired({ PORT: 0, LOG_LEVEL: 'silent' }, logger)).not.toThrow();
    expect(error).toHaveBeenCalledWith(
      { event: 'guard.disabled' },
      'approvals and rules routes will answer 502',
    );
  });
});

describe('optionalDeps devPlaintextRegistryAdmin', () => {
  const config = { PORT: 0, LOG_LEVEL: 'silent' } as const;

  it('is on only with MAGNET_INSECURE_DEV_AUTH=1 outside production', () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    expect(optionalDeps(config).devPlaintextRegistryAdmin).toBe(true);
    expect(optionalDeps(config).devPlaintextComputer).toBe(true);
  });

  it.each([undefined, ''])('is off when MAGNET_INSECURE_DEV_AUTH is %j', (value) => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', value);
    expect(optionalDeps(config).devPlaintextRegistryAdmin).toBe(false);
    expect(optionalDeps(config).devPlaintextComputer).toBe(false);
  });

  it('is off in production even with the opt-in', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    expect(optionalDeps(config).devPlaintextRegistryAdmin).toBe(false);
    expect(optionalDeps(config).devPlaintextComputer).toBe(false);
  });
});

const FIXTURES = new URL('../../../packages/service-kit/src/__fixtures__/', import.meta.url);
const fixture = (name: string): string => fileURLToPath(new URL(name, FIXTURES));
/** The service-kit test server certificate stands in for the platform-api workload SVID. */
const workloadTls = {
  GUARD_URL: 'https://policy-guard.test:4201',
  GUARD_TLS_CERT: fixture('test-server.crt'),
  GUARD_TLS_KEY: fixture('test-server.key'),
  GUARD_TLS_CA: fixture('test-ca.crt'),
};
const HTTP_FORBIDDEN = 403;

/** Listen on `port` (0 = any free one) on all interfaces, as startHttpServer does. */
function listen(port = 0): Promise<Server> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(port, () => resolve(s));
  });
}
const closeServer = (s: Server) => new Promise<void>((resolve) => s.close(() => resolve()));

/** A port that was free a moment ago. */
async function freePort(): Promise<number> {
  const s = await listen();
  const { port } = s.address() as { port: number };
  await closeServer(s);
  return port;
}

/** True when nothing listens on `port` (it can be bound again). */
async function portFree(port: number): Promise<boolean> {
  const s = await listen(port).catch(() => undefined);
  if (s === undefined) return false;
  await closeServer(s);
  return true;
}

/** POST an empty body to the internal listener over mTLS as the fixture workload `allowed`. */
function postInternal(port: number): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        ...{ host: '127.0.0.1', port, path: ROUTINE_ACTIONS_PATH, method: 'POST' },
        ...{ servername: 'localhost', ca: readFileSync(workloadTls.GUARD_TLS_CA) },
        cert: readFileSync(fixture('test-allowed.crt')),
        key: readFileSync(fixture('test-allowed.key')),
      },
      (res) => {
        let data = '';
        res.on('data', (c: Buffer) => (data += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }));
      },
    );
    req.on('error', reject);
    req.end('{}');
  });
}

describe('internal listener', () => {
  const logger = createLogger('platform-api', 'silent');
  const full = {
    db: fullModeEnv.DATABASE_URL,
    issuer: fullModeEnv.OIDC_ISSUER,
    audience: fullModeEnv.OIDC_AUDIENCE,
    registry: fullModeEnv.REGISTRY_URL,
    origin: fullModeEnv.WEB_ORIGIN,
  };
  const configWith = (internalPort: number, extra: Record<string, string> = {}) => ({
    ...fullModeEnv,
    ...extra,
    INTERNAL_PORT: internalPort,
  });

  it('serves the routine-actions handler over mTLS on INTERNAL_PORT and closes with the server', async () => {
    const internalPort = await freePort();
    const config = configWith(internalPort, workloadTls);
    const handle = await startFull(config, logger, { ...full, ...optionalDeps(config) });
    try {
      // Only agent-worker is admitted, so another workload is refused by the handler itself.
      expect(await postInternal(internalPort)).toEqual({
        status: HTTP_FORBIDDEN,
        body: { ok: false, text: 'caller_not_allowed: caller not allowed' },
      });
    } finally {
      await handle.close();
    }
    expect(await portFree(internalPort)).toBe(true);
    expect(await portFree(handle.port)).toBe(true);
  });

  it('logs internal.disabled and serves no listener without the GUARD_TLS_* trio', async () => {
    const internalPort = await freePort();
    const warn = vi.spyOn(logger, 'warn');
    const config = configWith(internalPort);
    const handle = await startFull(config, logger, { ...full, ...optionalDeps(config) });
    try {
      expect(warn).toHaveBeenCalledWith(
        { event: 'internal.disabled' },
        'workload TLS not configured; POST /v1/routine-actions disabled',
      );
      expect(await portFree(internalPort)).toBe(true);
    } finally {
      await handle.close();
      warn.mockRestore();
    }
  });

  it('closes the started public server when the internal listener cannot bind', async () => {
    const taken = await listen();
    const internalPort = (taken.address() as { port: number }).port;
    const publicPort = await freePort();
    const config = { ...configWith(internalPort, workloadTls), PORT: publicPort };
    try {
      await expect(startFull(config, logger, { ...full, ...optionalDeps(config) })).rejects.toThrow(
        /EADDRINUSE/,
      );
      expect(await portFree(publicPort)).toBe(true);
    } finally {
      await closeServer(taken);
    }
  });
});

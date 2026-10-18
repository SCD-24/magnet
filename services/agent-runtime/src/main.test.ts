import { createLogger } from '@magnet/service-kit';
import { describe, expect, it } from 'vitest';
import { configSchema } from './config.js';
import { idleReason, loadRuntimeConfig, start } from './main.js';
import { isRuntimeConfigured, missingRuntimeKeys } from './runtime.js';

function captureLogger(): { logger: ReturnType<typeof createLogger>; lines: string[] } {
  const lines: string[] = [];
  const sink = { write: (line: string) => void lines.push(line) };
  return { logger: createLogger('agent-runtime', 'info', sink), lines };
}

describe('agent-runtime', () => {
  it('never runs health-only silently: /healthz is 503 and an error names the unset keys', async () => {
    const { logger, lines } = captureLogger();
    const handle = await start(configSchema.parse({ PORT: '0' }), logger);
    try {
      const res = await fetch(`http://127.0.0.1:${String(handle.port)}/healthz`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        status: 'not_ready',
        service: 'agent-runtime',
        reason: idleReason(['DATABASE_URL', 'REGISTRY_URL', 'MEMORY_ENGINE_URL']),
      });
      const missing = await fetch(`http://127.0.0.1:${String(handle.port)}/nope`);
      expect(missing.status).toBe(404);
      const disabled = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(disabled).toContainEqual(
        expect.objectContaining({
          event: 'runtime.disabled',
          missing: ['DATABASE_URL', 'REGISTRY_URL', 'MEMORY_ENGINE_URL'],
        }),
      );
    } finally {
      await handle.close();
    }
  });
});

describe('runtime configuration', () => {
  const core = {
    DATABASE_URL: 'postgres://x',
    REGISTRY_URL: 'http://registry:4101',
    MEMORY_ENGINE_URL: 'http://memory:4103',
  };

  it('starts with only the core keys: tool catalog, guard and TLS are optional in dev', () => {
    const config = configSchema.parse(core);
    expect(missingRuntimeKeys(config)).toEqual([]);
    expect(isRuntimeConfigured(config)).toBe(true);
  });

  it('names each unset core key', () => {
    const config = configSchema.parse({ REGISTRY_URL: core.REGISTRY_URL });
    expect(missingRuntimeKeys(config)).toEqual(['DATABASE_URL', 'MEMORY_ENGINE_URL']);
    expect(isRuntimeConfigured(config)).toBe(false);
  });

  it('matches the dev manifest: deploy/services.yaml leaves the tool registry and TLS empty', () => {
    // Compose and dev:all drop empty values, so this is what a local stack passes in (#234).
    const config = configSchema.parse({ ...core, TEMPORAL_ADDRESS: 'temporal:7233' });
    expect(config.TOOL_REGISTRY_URL).toBeUndefined();
    expect(config.RUNTIME_TLS_CERT).toBeUndefined();
    expect(isRuntimeConfigured(config)).toBe(true);
  });
});

describe('loadRuntimeConfig', () => {
  it('logs config.invalid and refuses to start on a partly set RUNTIME_TLS_* trio', () => {
    const { logger, lines } = captureLogger();
    expect(() => loadRuntimeConfig({ RUNTIME_TLS_CERT: '/tls/cert.pem' }, logger)).toThrow(
      /RUNTIME_TLS_KEY: RUNTIME_TLS_CERT, RUNTIME_TLS_KEY and RUNTIME_TLS_CA must be set together/,
    );
    const logged = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged).toContainEqual(
      expect.objectContaining({
        level: 50,
        event: 'config.invalid',
        reason: expect.stringContaining('RUNTIME_TLS_CA') as unknown,
      }),
    );
    expect(lines.join('')).not.toContain('/tls/cert.pem');
  });

  it('returns the parsed config when it is valid', () => {
    const { logger, lines } = captureLogger();
    expect(loadRuntimeConfig({ PORT: '0' }, logger).PORT).toBe(0);
    expect(lines).toEqual([]);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { start, warnReservedHandles } from './main.js';

afterEach(() => vi.unstubAllEnvs());

describe('agent-registry', () => {
  it('refuses to start without DATABASE_URL in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    await expect(start({ PORT: 0, GRPC_PORT: 0, LOG_LEVEL: 'silent' })).rejects.toThrow(
      /DATABASE_URL/,
    );
  });

  it('serves /healthz and 404s unknown paths', async () => {
    const handle = await start({ PORT: 0, GRPC_PORT: 0, LOG_LEVEL: 'silent' });
    try {
      const ok = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ status: 'ok', service: 'agent-registry' });
      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.close();
    }
  });
});

describe('warnReservedHandles', () => {
  const logger = () => ({ warn: vi.fn(), error: vi.fn() });
  type Log = Parameters<typeof warnReservedHandles>[1];

  it('logs one warning per reserved handle', async () => {
    const log = logger();
    const query = vi.fn().mockResolvedValue({
      rows: [
        { agent_id: 'a1', handle: '@all' },
        { agent_id: 'a2', handle: '@here' },
      ],
    });
    await warnReservedHandles({ query } as never, log as unknown as Log);
    expect(query.mock.calls[0]?.[1]).toEqual([['@here', '@everyone', '@all']]);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn.mock.calls[0]?.[0]).toEqual({ agentId: 'a1', handle: '@all' });
  });

  it('logs a query error without throwing', async () => {
    const log = logger();
    const query = vi.fn().mockRejectedValue(new Error('db down'));
    await expect(
      warnReservedHandles({ query } as never, log as unknown as Log),
    ).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

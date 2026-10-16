import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';
import { startHealthServer } from './health.js';
import type { HealthServer } from './health.js';

let handle: HealthServer | undefined;
const sink = { write: () => undefined };

afterEach(async () => {
  await handle?.close();
  handle = undefined;
});

async function boot(): Promise<HealthServer> {
  handle = await startHealthServer({
    service: 'demo',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('demo', 'info', sink),
  });
  return handle;
}

describe('startHealthServer', () => {
  it('serves /healthz as JSON on the bound port', async () => {
    const { port } = await boot();
    expect(port).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ status: 'ok', service: 'demo' });
  });

  it('returns 404 for unknown paths', async () => {
    const { port } = await boot();
    const res = await fetch(`http://127.0.0.1:${port}/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: 'not_found', message: 'not found' });
  });

  it('close resolves', async () => {
    const h = await boot();
    await expect(h.close()).resolves.toBeUndefined();
    handle = undefined;
  });
});

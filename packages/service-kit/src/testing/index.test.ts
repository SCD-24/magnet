import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { listenEphemeral } from './index.js';

describe('listenEphemeral', () => {
  it('serves requests at url and stops accepting after close', async () => {
    const server = createServer((_req, res) => res.end('pong'));
    const { url, port, close } = await listenEphemeral(server);
    expect(port).toBeGreaterThan(0);
    expect(await (await fetch(url)).text()).toBe('pong');
    await close();
    expect(server.listening).toBe(false);
    await expect(fetch(url)).rejects.toThrow();
  });
});

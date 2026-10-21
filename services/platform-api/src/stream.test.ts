import { ulid } from 'ulid';
import { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import { closeCode, useStreamServer } from './stream-harness.js';

const USER_A = ulid();
const USER_B = ulid();
const UNAUTHORIZED = 4401;
const { url } = useStreamServer({ a: USER_A, b: USER_B });

describe('stream auth', () => {
  it('closes 4401 when no auth frame arrives in time', async () => {
    const ws = new WebSocket(url());
    expect(await closeCode(ws)).toBe(UNAUTHORIZED);
  });

  it('closes 4401 on a bad token', async () => {
    const ws = new WebSocket(url());
    await new Promise((resolve) => ws.once('open', resolve));
    const closed = closeCode(ws);
    ws.send(JSON.stringify({ type: 'auth', token: 'evil' }));
    expect(await closed).toBe(UNAUTHORIZED);
  });

  it('destroys upgrades on other paths', async () => {
    const ws = new WebSocket(url().replace('/v1/stream', '/other'));
    const err = await new Promise((resolve) => ws.once('error', resolve));
    expect(err).toBeInstanceOf(Error);
  });
});

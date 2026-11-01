import { ulid } from 'ulid';
import { WebSocket } from 'ws';
import { Code, ConnectError } from '@connectrpc/connect';
import { AuthError } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import { closeInfo, closeCode, useStreamServer } from './stream-harness.js';
import type { StreamOverrides } from './stream-harness.js';

const USER_A = ulid();
const USER_B = ulid();
const UNAUTHORIZED = 4401;
const INTERNAL = 1011;
const { url, override } = useStreamServer({ a: USER_A, b: USER_B });

function fakeLogger(): Logger {
  return { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as Logger;
}

function rejecting(err: Error): NonNullable<StreamOverrides['verifier']> {
  return { verify: () => Promise.reject(err) };
}

async function authClose(frame = JSON.stringify({ type: 'auth', token: 'good-a' })) {
  const ws = new WebSocket(url());
  await new Promise((resolve) => ws.once('open', resolve));
  const closed = closeInfo(ws);
  ws.send(frame);
  return closed;
}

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

  it('closes 4401 and logs bad_frame on an unparseable auth frame', async () => {
    const logger = fakeLogger();
    override({ logger });
    expect(await authClose('not json')).toEqual({ code: UNAUTHORIZED, reason: 'unauthorized' });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'stream.auth_rejected', reason: 'bad_frame' }),
      expect.any(String),
    );
  });

  it('closes 4401 with the reason for an expired token and logs the skew', async () => {
    const logger = fakeLogger();
    const exp = Math.floor(Date.now() / 1000) - 120;
    override({
      logger,
      verifier: rejecting(Object.assign(new AuthError('expired', 'x'), { exp })),
    });
    expect(await authClose()).toEqual({ code: UNAUTHORIZED, reason: 'expired' });
    const [fields] = vi.mocked(logger.warn).mock.calls[0] as [{ expSkewSec: number }];
    expect(fields).toMatchObject({ event: 'stream.auth_rejected', reason: 'expired' });
    expect(fields.expSkewSec).toBeGreaterThanOrEqual(120);
  });

  it('closes 1011 and logs stage verify when the verifier throws a plain error', async () => {
    const logger = fakeLogger();
    override({ logger, verifier: rejecting(new Error('boom')) });
    expect(await authClose()).toEqual({ code: INTERNAL, reason: 'internal error' });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'stream.auth_failed', stage: 'verify', err: 'boom' }),
      expect.any(String),
    );
  });

  it('closes 1011 when JWKS discovery fails', async () => {
    override({ verifier: rejecting(new AuthError('discovery', 'jwks down')) });
    expect((await authClose()).code).toBe(INTERNAL);
  });

  it('closes 1011 and logs stage ensureUser with the connect code', async () => {
    const logger = fakeLogger();
    const err = new ConnectError('guard down', Code.Unavailable);
    override({
      logger,
      userDirectory: {
        ensureUser: () => Promise.reject(err),
      } as unknown as StreamOverrides['userDirectory'],
    });
    expect((await authClose()).code).toBe(INTERNAL);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'stream.auth_failed',
        stage: 'ensureUser',
        code: Code.Unavailable,
      }),
      expect.any(String),
    );
  });

  it('destroys upgrades on other paths', async () => {
    const ws = new WebSocket(url().replace('/v1/stream', '/other'));
    const err = await new Promise((resolve) => ws.once('error', resolve));
    expect(err).toBeInstanceOf(Error);
  });
});

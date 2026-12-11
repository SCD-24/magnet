import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { UserSecrets } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import type { UserSecretRow } from '@magnet/db';
import {
  GatewayFailure,
  PUT_HOST_ROUTES_TIMEOUT_MS,
  SECRET_WRITE_TIMEOUT_MS,
  deleteSecret,
  putHostRoutes,
  putSecret,
} from './secrets-gateway.js';

const AT = { userId: '01HZX3K9Q2M8R5T7V0W4Y6B1CD', host: 'api.github.com' };
const SHORT_MS = 50;
const WRITE = { routes: [], generation: 7n };

/** A UserSecrets client whose PutHostRoutes is `handler`; the in-memory transport applies deadlines. */
function clientWith(handler: (signal: AbortSignal) => Promise<object>) {
  const transport = createRouterTransport(({ service }) => {
    service(UserSecrets, { putHostRoutes: (_req, ctx) => handler(ctx.signal) });
  });
  return createClient(UserSecrets, transport);
}

describe('putHostRoutes', () => {
  it('waits at most 10 s: the deadline is on the call, not left to the caller', () => {
    expect(PUT_HOST_ROUTES_TIMEOUT_MS).toBe(10_000);
    const stub = vi.fn().mockResolvedValue({});
    const grpc = { putHostRoutes: stub } as unknown as Parameters<typeof putHostRoutes>[0];
    return putHostRoutes(grpc, AT, WRITE).then(() => {
      expect(stub).toHaveBeenCalledWith(
        { ...AT, routes: [], generation: WRITE.generation },
        { timeoutMs: PUT_HOST_ROUTES_TIMEOUT_MS },
      );
    });
  });

  it('gives up on a gateway that never answers, as "timeout" without its text', async () => {
    let aborted = false;
    const hung = clientWith(
      (signal) =>
        new Promise<object>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new ConnectError('hung gateway detail', Code.Canceled));
          });
        }),
    );
    const started = Date.now();
    const err: unknown = await putHostRoutes(hung, AT, WRITE, SHORT_MS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayFailure);
    expect((err as GatewayFailure).refusal).toBe('timeout');
    expect(String(err)).not.toContain('hung gateway detail');
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(SHORT_MS * 40);
  });

  it('passes a quick answer through', async () => {
    const quick = clientWith(() => Promise.resolve({}));
    await expect(putHostRoutes(quick, AT, WRITE, SHORT_MS)).resolves.toBeUndefined();
  });

  it('answers a write the gateway found stale (Aborted) as "upstream", without its text', async () => {
    const stale = clientWith(() => Promise.reject(new ConnectError('newer write', Code.Aborted)));
    const err: unknown = await putHostRoutes(stale, AT, WRITE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayFailure);
    expect((err as GatewayFailure).refusal).toBe('upstream');
    expect(String(err)).not.toContain('newer write');
  });
});

/** A gateway whose PutSecret and DeleteSecret hang until the deadline cancels them. */
function hungGateway(seen: { aborted: number }) {
  const hang = (signal: AbortSignal) =>
    new Promise<object>((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        seen.aborted += 1;
        reject(new ConnectError('hung gateway detail', Code.Canceled));
      });
    });
  const transport = createRouterTransport(({ service }) => {
    service(UserSecrets, {
      putSecret: (_req, ctx) => hang(ctx.signal),
      deleteSecret: (_req, ctx) => hang(ctx.signal),
    });
  });
  return createClient(UserSecrets, transport);
}

describe('putSecret and deleteSecret deadline', () => {
  const ROW = {
    ...{ user_id: AT.userId, name: 'gh', host: AT.host, scheme: 'bearer' },
    ...{ header: null, username: null, injections: [] },
  } as unknown as UserSecretRow;

  it('share the 10 s write deadline with PutHostRoutes', () => {
    expect(SECRET_WRITE_TIMEOUT_MS).toBe(10_000);
    expect(PUT_HOST_ROUTES_TIMEOUT_MS).toBe(SECRET_WRITE_TIMEOUT_MS);
  });

  it('pass the deadline on the call', async () => {
    const stubs = {
      putSecret: vi.fn().mockResolvedValue({}),
      deleteSecret: vi.fn().mockResolvedValue({}),
    };
    const grpc = stubs as unknown as Parameters<typeof putSecret>[0];
    await putSecret(grpc, ROW, { value: 'v' }, WRITE);
    await deleteSecret(grpc, { userId: AT.userId, name: 'gh' }, WRITE);
    const opts = { timeoutMs: SECRET_WRITE_TIMEOUT_MS };
    expect(stubs.putSecret).toHaveBeenCalledWith(expect.objectContaining({ name: 'gh' }), opts);
    expect(stubs.deleteSecret).toHaveBeenCalledWith(
      { userId: AT.userId, name: 'gh', routes: [], generation: WRITE.generation },
      opts,
    );
  });

  it('give up on a hung gateway as "timeout" without its text, and abort the call', async () => {
    const seen = { aborted: 0 };
    const hung = hungGateway(seen);
    const started = Date.now();
    const errs = await Promise.all([
      putSecret(hung, ROW, { value: 'v' }, WRITE, SHORT_MS).catch((e: unknown) => e),
      deleteSecret(hung, { userId: AT.userId, name: 'gh' }, WRITE, SHORT_MS).catch(
        (e: unknown) => e,
      ),
    ]);
    for (const err of errs) {
      expect(err).toBeInstanceOf(GatewayFailure);
      expect((err as GatewayFailure).refusal).toBe('timeout');
      expect(String(err)).not.toContain('hung gateway detail');
    }
    expect(seen.aborted).toBe(2);
    expect(Date.now() - started).toBeLessThan(SHORT_MS * 40);
  });

  it('keep "unavailable" for an unreachable gateway, apart from "timeout"', async () => {
    const down = { putSecret: vi.fn().mockRejectedValue(new ConnectError('x', Code.Unavailable)) };
    const grpc = down as unknown as Parameters<typeof putSecret>[0];
    const err: unknown = await putSecret(grpc, ROW, { value: 'v' }, WRITE).catch((e: unknown) => e);
    expect((err as GatewayFailure).refusal).toBe('unavailable');
  });
});

import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { UserSecrets } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { GatewayFailure, PUT_HOST_ROUTES_TIMEOUT_MS, putHostRoutes } from './secrets-gateway.js';

const AT = { userId: '01HZX3K9Q2M8R5T7V0W4Y6B1CD', host: 'api.github.com' };
const SHORT_MS = 50;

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
    return putHostRoutes(grpc, AT, []).then(() => {
      expect(stub).toHaveBeenCalledWith(
        { ...AT, routes: [] },
        { timeoutMs: PUT_HOST_ROUTES_TIMEOUT_MS },
      );
    });
  });

  it('gives up on a gateway that never answers, as "unavailable" without its text', async () => {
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
    const err: unknown = await putHostRoutes(hung, AT, [], SHORT_MS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayFailure);
    expect((err as GatewayFailure).refusal).toBe('unavailable');
    expect(String(err)).not.toContain('hung gateway detail');
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(SHORT_MS * 40);
  });

  it('passes a quick answer through', async () => {
    const quick = clientWith(() => Promise.resolve({}));
    await expect(putHostRoutes(quick, AT, [], SHORT_MS)).resolves.toBeUndefined();
  });
});

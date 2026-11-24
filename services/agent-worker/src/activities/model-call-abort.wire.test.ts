import { Code, createClient, createRouterTransport } from '@connectrpc/connect';
import { ModelGateway } from '@magnet/guard-proto';
import { describe, expect, it } from 'vitest';
import { generateOrFail } from './step-checkpoint.js';
import type { ActivityDeps, GenerateRequest } from './step.js';

/** A user cancel must stop the gateway call itself, not only the worker's wait for it. */
describe('a model call aborted over a Connect transport', () => {
  it('reaches the gateway handler as a cancelled call and ends the worker call as Canceled', async () => {
    let reached: () => void = () => undefined;
    const received = new Promise<void>((resolve) => (reached = resolve));
    let sawCancel: () => void = () => undefined;
    const cancelled = new Promise<void>((resolve) => (sawCancel = resolve));
    const transport = createRouterTransport(({ service }) => {
      service(ModelGateway, {
        // Never answers: it ends only when the caller cancels the call.
        generate: (_req, ctx) =>
          new Promise((_resolve, reject) => {
            reached();
            ctx.signal.addEventListener('abort', () => {
              sawCancel();
              reject(ctx.signal.reason);
            });
          }),
      });
    });
    const client = createClient(ModelGateway, transport);
    const generate: ActivityDeps['model']['generate'] = (req, options) =>
      client.generate(req, options);
    const deps = { model: { generate } };
    const abort = new AbortController();
    const call = generateOrFail(
      deps as unknown as ActivityDeps,
      { userId: 'u' } as GenerateRequest,
      abort.signal,
    ).catch((e: unknown) => e);
    await received;
    abort.abort();
    await cancelled;
    // generateOrFail wraps a gateway error; its cause keeps the Connect code.
    const err = (await call) as { cause?: { code?: Code } };
    expect(err.cause?.code).toBe(Code.Canceled);
  });
});

import { Code, ConnectError, createRouterTransport } from '@connectrpc/connect';
import { createClient } from '@connectrpc/connect';
import { ModelGateway } from '@magnet/guard-proto';
import { UPSTREAM_STATUS_HEADER } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { gatewayFailure } from './gateway-failure.js';

/** The status header must survive the client/server hop the gateway error really takes. */
describe('gatewayFailure over a Connect transport', () => {
  it('keeps the status the gateway set in its error metadata', async () => {
    const transport = createRouterTransport(({ service }) => {
      service(ModelGateway, {
        generate: () => {
          throw new ConnectError(
            'model provider unavailable (HTTP 529)',
            Code.Unavailable,
            new Headers({ [UPSTREAM_STATUS_HEADER]: '529' }),
          );
        },
      });
    });
    const err: unknown = await createClient(ModelGateway, transport)
      .generate({})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectError);
    expect(gatewayFailure(err as ConnectError).details).toEqual([
      { modelGatewayCode: 'Unavailable', upstreamStatus: 529 },
    ]);
  });
});

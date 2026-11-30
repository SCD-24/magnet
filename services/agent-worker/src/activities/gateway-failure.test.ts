import { Code, ConnectError } from '@connectrpc/connect';
import { CONTEXT_TOO_LONG_HEADER, UPSTREAM_STATUS_HEADER } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { gatewayFailure } from './gateway-failure.js';

describe('gatewayFailure', () => {
  it('carries the Connect code name and keeps the message and cause', () => {
    const e = new ConnectError('down', Code.Unavailable);
    const f = gatewayFailure(e);
    expect(f).toMatchObject({
      message: e.message,
      type: 'ModelGatewayError',
      nonRetryable: false,
      details: [{ modelGatewayCode: 'Unavailable' }],
      cause: e,
    });
    expect(f.details?.[0]).not.toHaveProperty('upstreamStatus');
  });

  it.each([
    [Code.Unauthenticated, true],
    [Code.InvalidArgument, true],
    [Code.ResourceExhausted, false],
  ])('marks code %i nonRetryable=%s', (code, nonRetryable) => {
    expect(gatewayFailure(new ConnectError('x', code)).nonRetryable).toBe(nonRetryable);
  });

  it('types a refusal flagged context-too-long apart, still non-retryable, keeping the code name', () => {
    const metadata = { [CONTEXT_TOO_LONG_HEADER]: '1', [UPSTREAM_STATUS_HEADER]: '400' };
    const f = gatewayFailure(new ConnectError('x', Code.InvalidArgument, metadata));
    expect(f).toMatchObject({ type: 'ModelContextTooLong', nonRetryable: true });
    expect(f.details).toEqual([{ modelGatewayCode: 'InvalidArgument', upstreamStatus: 400 }]);
  });

  it.each(['0', 'true', ''])('ignores the flag value %j: only 1 counts', (value) => {
    const metadata = { [CONTEXT_TOO_LONG_HEADER]: value };
    const f = gatewayFailure(new ConnectError('x', Code.InvalidArgument, metadata));
    expect(f.type).toBe('ModelGatewayError');
  });

  it('copies the provider status from the error metadata as a number', () => {
    const metadata = { [UPSTREAM_STATUS_HEADER]: '529' };
    const f = gatewayFailure(new ConnectError('down', Code.Unavailable, metadata));
    expect(f.details).toEqual([{ modelGatewayCode: 'Unavailable', upstreamStatus: 529 }]);
  });

  it.each(['abc', '99', '1000', '', '4 29', '429.5'])('drops an invalid status %j', (bad) => {
    const metadata = { [UPSTREAM_STATUS_HEADER]: bad };
    const f = gatewayFailure(new ConnectError('down', Code.Unavailable, metadata));
    expect(f.details).toEqual([{ modelGatewayCode: 'Unavailable' }]);
  });
});

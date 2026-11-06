import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { peerSpiffeId, requireCaller, spiffeId } from '@magnet/service-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXECUTOR_CALLERS } from './callers.js';

const ctxFor = (peer: string | undefined): HandlerContext =>
  ({
    values: createContextValues().set(
      peerSpiffeId,
      peer === undefined ? undefined : spiffeId(peer),
    ),
  }) as HandlerContext;

const codeOf = (fn: () => void): Code | undefined => {
  try {
    fn();
  } catch (e) {
    return ConnectError.from(e).code;
  }
  return undefined;
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('EXECUTOR_CALLERS', () => {
  it('allows policy-guard only', () => {
    expect(EXECUTOR_CALLERS).toEqual([spiffeId('policy-guard')]);
  });

  it('allows policy-guard and denies any other SPIFFE id', () => {
    expect(codeOf(() => requireCaller(ctxFor('policy-guard'), EXECUTOR_CALLERS))).toBeUndefined();
    for (const peer of ['agent-worker', 'platform-api']) {
      expect(codeOf(() => requireCaller(ctxFor(peer), EXECUTOR_CALLERS))).toBe(
        Code.PermissionDenied,
      );
    }
  });

  it('allows a no-peer call under the insecure dev flag', () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    expect(codeOf(() => requireCaller(ctxFor(undefined), EXECUTOR_CALLERS))).toBeUndefined();
  });

  it('denies a no-peer call without the insecure dev flag', () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '');
    expect(codeOf(() => requireCaller(ctxFor(undefined), EXECUTOR_CALLERS))).toBe(
      Code.PermissionDenied,
    );
  });
});

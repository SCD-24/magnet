import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import { guardErrorCode, isTransientGuardError } from './guard-error.js';

const TRANSIENT = [
  Code.Unavailable,
  Code.DeadlineExceeded,
  Code.ResourceExhausted,
  Code.Aborted,
  Code.Canceled,
  Code.Unknown,
  Code.Internal,
  Code.Unauthenticated,
];
const PERMANENT = [
  Code.InvalidArgument,
  Code.NotFound,
  Code.AlreadyExists,
  Code.FailedPrecondition,
  Code.OutOfRange,
  Code.Unimplemented,
  Code.PermissionDenied,
];

describe('isTransientGuardError', () => {
  it.each(TRANSIENT.map((c) => [Code[c], c]))('%s is transient', (_name, code) => {
    expect(isTransientGuardError(new ConnectError('x', code))).toBe(true);
  });

  it.each(PERMANENT.map((c) => [Code[c], c]))('%s is permanent', (_name, code) => {
    expect(isTransientGuardError(new ConnectError('x', code))).toBe(false);
  });

  it('a code-less error (a raw connection failure) is transient', () => {
    expect(isTransientGuardError(new Error('connect ECONNREFUSED'))).toBe(true);
    expect(isTransientGuardError('socket hang up')).toBe(true);
  });
});

describe('guardErrorCode', () => {
  it('names the code, Unknown for a code-less error', () => {
    expect(guardErrorCode(new ConnectError('x', Code.InvalidArgument))).toBe('InvalidArgument');
    expect(guardErrorCode(new Error('x'))).toBe('Unknown');
  });
});

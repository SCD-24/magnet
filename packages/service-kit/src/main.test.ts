import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Code, ConnectError } from '@connectrpc/connect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidArgument, readGrpcTls } from './grpc.js';
import { cleanupThenThrow, runAsMain } from './main.js';

describe('readGrpcTls', () => {
  let dir: string;
  let paths: { GRPC_TLS_CERT: string; GRPC_TLS_KEY: string; GRPC_TLS_CA: string };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'grpc-tls-'));
    paths = {
      GRPC_TLS_CERT: join(dir, 'cert.pem'),
      GRPC_TLS_KEY: join(dir, 'key.pem'),
      GRPC_TLS_CA: join(dir, 'ca.pem'),
    };
    writeFileSync(paths.GRPC_TLS_CERT, 'cert-bytes');
    writeFileSync(paths.GRPC_TLS_KEY, 'key-bytes');
    writeFileSync(paths.GRPC_TLS_CA, 'ca-bytes');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads all three files when all are set', () => {
    const tls = readGrpcTls(paths);
    expect(tls?.cert.toString()).toBe('cert-bytes');
    expect(tls?.key.toString()).toBe('key-bytes');
    expect(tls?.ca.toString()).toBe('ca-bytes');
  });

  it.each(['GRPC_TLS_CERT', 'GRPC_TLS_KEY', 'GRPC_TLS_CA'] as const)(
    'returns undefined when %s is missing',
    (missing) => {
      expect(readGrpcTls({ ...paths, [missing]: undefined })).toBeUndefined();
    },
  );
});

describe('invalidArgument', () => {
  it('builds a ConnectError with InvalidArgument and the message', () => {
    const err = invalidArgument('bad_input');
    expect(err).toBeInstanceOf(ConnectError);
    expect(err.code).toBe(Code.InvalidArgument);
    expect(err.rawMessage).toBe('bad_input');
  });
});

describe('cleanupThenThrow', () => {
  it('closes health then ends pool, then rethrows the same error', async () => {
    const calls: string[] = [];
    const health = { close: vi.fn(async () => void calls.push('health')) };
    const pool = { end: vi.fn(async () => void calls.push('pool')) };
    const boom = new Error('boom');
    await expect(cleanupThenThrow(health, pool)(boom)).rejects.toBe(boom);
    expect(calls).toEqual(['health', 'pool']);
  });
});

describe('runAsMain', () => {
  it('does not start when argv[1] does not match metaUrl', async () => {
    const start = vi.fn(async () => ({ close: async () => undefined }));
    const onceSpy = vi.spyOn(process, 'once');
    await runAsMain('file:///somewhere/else.js', start);
    expect(start).not.toHaveBeenCalled();
    expect(onceSpy).not.toHaveBeenCalled();
    onceSpy.mockRestore();
  });
});

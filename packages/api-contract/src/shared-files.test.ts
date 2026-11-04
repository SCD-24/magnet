import { describe, expect, it } from 'vitest';
import {
  ListSharedFilesQuery,
  ListSharedFilesResponse,
  MoveSharedFileRequest,
  SharedFile,
  SharedFileErrorBody,
  SharedFileErrorCode,
} from './index.js';

const SHA = 'a'.repeat(64);
const file = {
  path: 'docs/a.txt',
  size: 3,
  sha256: SHA,
  version: 1,
  updated_at: '2025-01-02T03:04:05.000Z',
  last_actor: { kind: 'user', id: '01HZX0000000000000000000AA' },
};
const LIMIT_MAX = 500;

describe('SharedFile', () => {
  it('accepts a user or agent actor', () => {
    expect(SharedFile.safeParse(file).success).toBe(true);
    const agent = { ...file, last_actor: { kind: 'agent', id: 'agent-1' } };
    expect(SharedFile.safeParse(agent).success).toBe(true);
  });

  it('rejects a bad sha, version 0, a negative size and an unknown actor kind', () => {
    expect(SharedFile.safeParse({ ...file, sha256: 'xyz' }).success).toBe(false);
    expect(SharedFile.safeParse({ ...file, version: 0 }).success).toBe(false);
    expect(SharedFile.safeParse({ ...file, size: -1 }).success).toBe(false);
    expect(SharedFile.safeParse({ ...file, last_actor: { kind: 'bot', id: 'x' } }).success).toBe(
      false,
    );
  });
});

describe('ListSharedFilesQuery', () => {
  it('coerces the limit from a query string and bounds it', () => {
    expect(ListSharedFilesQuery.parse({ limit: '25' })).toEqual({ limit: 25 });
    expect(ListSharedFilesQuery.safeParse({ limit: '0' }).success).toBe(false);
    expect(ListSharedFilesQuery.safeParse({ limit: String(LIMIT_MAX + 1) }).success).toBe(false);
    expect(ListSharedFilesQuery.safeParse({ limit: '1.5' }).success).toBe(false);
  });

  it('accepts an empty query and rejects an empty prefix', () => {
    expect(ListSharedFilesQuery.parse({})).toEqual({});
    expect(ListSharedFilesQuery.safeParse({ prefix: '' }).success).toBe(false);
  });
});

describe('ListSharedFilesResponse', () => {
  it('allows a null or string nextPageToken', () => {
    expect(ListSharedFilesResponse.safeParse({ files: [file], nextPageToken: null }).success).toBe(
      true,
    );
    expect(ListSharedFilesResponse.safeParse({ files: [], nextPageToken: 'docs/a' }).success).toBe(
      true,
    );
    expect(ListSharedFilesResponse.safeParse({ files: [] }).success).toBe(false);
  });
});

describe('MoveSharedFileRequest', () => {
  it('requires from and to; expected_version is optional and positive', () => {
    expect(MoveSharedFileRequest.safeParse({ from: 'a', to: 'b' }).success).toBe(true);
    expect(
      MoveSharedFileRequest.safeParse({ from: 'a', to: 'b', expected_version: 2 }).success,
    ).toBe(true);
    expect(MoveSharedFileRequest.safeParse({ from: 'a' }).success).toBe(false);
    expect(
      MoveSharedFileRequest.safeParse({ from: 'a', to: 'b', expected_version: 0 }).success,
    ).toBe(false);
  });

  it('is strict', () => {
    expect(MoveSharedFileRequest.safeParse({ from: 'a', to: 'b', extra: 1 }).success).toBe(false);
  });
});

describe('SharedFileErrorBody', () => {
  it('lists the documented error codes', () => {
    expect([...SharedFileErrorCode.options].sort()).toEqual([
      'exists',
      'invalid_path',
      'invalid_request',
      'not_found',
      'quota_exceeded',
      'rate_limited',
      'shared_files_unavailable',
      'too_large',
      'version_mismatch',
    ]);
  });

  it('rejects an unknown code', () => {
    expect(SharedFileErrorBody.safeParse({ code: 'invalid_path', message: 'x' }).success).toBe(
      true,
    );
    expect(SharedFileErrorBody.safeParse({ code: 'nope', message: 'x' }).success).toBe(false);
  });
});

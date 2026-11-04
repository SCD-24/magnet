import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SharedFilesService } from './shared-files.js';
import {
  UPLOADS_PREFIX,
  UPLOAD_GLOBAL_CONCURRENCY,
  UPLOAD_MAX_BYTES,
  UPLOAD_RATE_MAX,
  UPLOAD_RATE_WINDOW_MS,
  UPLOAD_USER_CONCURRENCY,
  UploadGuard,
  safeUploadName,
  uploadPath,
} from './shared-uploads.js';
import { USER_A, raw, serve } from './shared-files-test-kit.js';

const storage = vi.hoisted(() => ({
  put: vi.fn(),
  usage: vi.fn(() => Promise.resolve(0)),
  get: vi.fn(() => Promise.resolve(null)),
}));

vi.mock('@magnet/db', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  putSharedFileDetailed: storage.put,
  sharedFilesUsage: storage.usage,
  getSharedFile: storage.get,
}));

const MIB = 1024 * 1024;
const fake: SharedFilesService = {
  pool: {} as pg.Pool,
  store: {} as SharedFilesService['store'],
  quotaBytes: 10,
};

describe('upload names', () => {
  it('builds uploads/<thread>/<ulid>-<safe name> and never repeats', () => {
    const a = uploadPath('t1', 'report.pdf');
    const b = uploadPath('t1', 'report.pdf');
    expect(a).toMatch(new RegExp(`^${UPLOADS_PREFIX}t1/[0-9A-HJKMNP-TV-Z]{26}-report\\.pdf$`));
    expect(a).not.toBe(b);
  });

  it.each([
    ['../../etc/passwd', 'passwd'],
    ['a\\b/c d.txt', 'c d.txt'],
    ['..', 'file'],
    ['', 'file'],
    ['.hidden', 'hidden'],
    ['we"ird;%.txt', 'we_ird__.txt'],
  ])('sanitises %j to %j', (raw, safe) => {
    expect(safeUploadName(raw)).toBe(safe);
  });

  it('caps the name length', () => {
    expect(safeUploadName('x'.repeat(500)).length).toBeLessThan(100);
  });
});

describe('UploadGuard', () => {
  afterEach(() => vi.useRealTimers());

  it('refuses over the rate and recovers after the window', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const guard = new UploadGuard();
    for (let i = 0; i < UPLOAD_RATE_MAX; i += 1) {
      const slot = guard.acquire('u');
      expect(typeof slot).toBe('function');
      (slot as () => void)();
    }
    expect(guard.acquire('u')).toBe('rate_limited');
    expect(typeof guard.acquire('other')).toBe('function');
    vi.advanceTimersByTime(UPLOAD_RATE_WINDOW_MS + 1);
    expect(typeof guard.acquire('u')).toBe('function');
  });

  it('caps in-flight uploads per user and overall, and frees slots on release', () => {
    const guard = new UploadGuard();
    const held = Array.from({ length: UPLOAD_USER_CONCURRENCY }, () => guard.acquire('u'));
    expect(guard.acquire('u')).toBe('busy');
    (held[0] as () => void)();
    expect(typeof guard.acquire('u')).toBe('function');
    const wide = new UploadGuard();
    for (let i = 0; i < UPLOAD_GLOBAL_CONCURRENCY; i += 1) wide.acquire(`user${String(i)}`);
    expect(wide.acquire('late')).toBe('busy');
  });
});

describe('shared-files uploads', () => {
  let server: HttpServer;
  const file = (path: string, size: number) => ({
    id: 'i',
    userId: USER_A,
    path,
    objectKey: 'k',
    sizeBytes: size,
    contentType: 'image/png',
    sha256: 'b'.repeat(64),
    version: 1,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    updatedBy: 'platform-api',
  });
  const post = (query: string, headers: Record<string, string> = {}, body = 'png') =>
    raw(server.port, 'POST', `/v1/shared-files:upload?${query}`, headers, body);

  beforeAll(async () => {
    server = await serve({ ...fake, quotaBytes: 50 * MIB });
  });
  afterAll(async () => {
    await server.close();
  });
  beforeEach(() => {
    storage.put.mockReset();
    storage.usage.mockReset().mockResolvedValue(0);
    storage.get.mockReset().mockResolvedValue(null);
  });
  afterEach(() => vi.useRealTimers());

  it('stores under a generated path, create-only, and returns the pin', async () => {
    storage.put.mockImplementation((_svc: unknown, input: { path: string }) =>
      Promise.resolve({ file: file(input.path, 3), created: true }),
    );
    const one = await post('thread=t1&name=a%20b.png', { 'content-type': 'image/png' });
    const two = await post('thread=t1&name=a%20b.png', { 'content-type': 'image/png' });
    expect(one.status).toBe(201);
    expect(one.json.path).toMatch(/^uploads\/t1\/[0-9A-Z]{26}-a b\.png$/);
    expect(one.json).toMatchObject({ version: 1, sha256: 'b'.repeat(64) });
    expect(one.json.path).not.toBe(two.json.path);
    const input = storage.put.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(input).toMatchObject({ userId: USER_A, expectedVersion: 0, contentType: 'image/png' });
    expect(input.path).toBe(one.json.path);
  });

  it('rejects a missing name or an unsafe thread id', async () => {
    for (const q of ['thread=t1', 'name=a.png', 'thread=..&name=a', 'thread=a%2Fb&name=a']) {
      const res = await post(q);
      expect([q, res.status, res.json.code]).toEqual([q, 400, 'invalid_request']);
    }
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('refuses client-chosen uploads/ paths on PUT and move; other paths still write', async () => {
    const put = await raw(server.port, 'PUT', '/v1/shared-files/uploads/t1/x-a.png', {}, 'x');
    expect([put.status, put.json.code]).toEqual([400, 'invalid_path']);
    const move = JSON.stringify({ from: 'a.txt', to: 'uploads/t1/x-a.png' });
    const res = await raw(server.port, 'POST', '/v1/shared-files:move', {}, move);
    expect([res.status, res.json.code]).toEqual([400, 'invalid_path']);
    expect(storage.put).not.toHaveBeenCalled();
    storage.put.mockResolvedValueOnce({ file: file('uploads.txt', 1), created: true });
    const ok = await raw(server.port, 'PUT', '/v1/shared-files/uploads.txt', {}, 'x');
    expect(ok.status).toBe(201);
  });

  it('refuses over 25 MB by Content-Length and by streamed bytes', async () => {
    const declared = await post(
      'thread=t&name=a',
      { 'content-length': String(UPLOAD_MAX_BYTES + 1) },
      undefined,
    );
    expect([declared.status, declared.json.code]).toEqual([413, 'too_large']);
    const streamed = await post('thread=t&name=a', {}, 'x'.repeat(UPLOAD_MAX_BYTES + 1));
    expect([streamed.status, streamed.json.code]).toEqual([413, 'too_large']);
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('counts uploads toward the quota', async () => {
    storage.usage.mockResolvedValue(50 * MIB);
    const res = await post('thread=t&name=a');
    expect([res.status, res.json.code]).toEqual([507, 'quota_exceeded']);
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('answers 429 once the per-user rate is spent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const limited = await serve({ ...fake, quotaBytes: 50 * MIB });
    storage.put.mockImplementation((_svc: unknown, input: { path: string }) =>
      Promise.resolve({ file: file(input.path, 3), created: true }),
    );
    try {
      for (let i = 0; i < UPLOAD_RATE_MAX; i += 1) {
        const ok = await raw(
          limited.port,
          'POST',
          '/v1/shared-files:upload?thread=t&name=a',
          {},
          'x',
        );
        expect(ok.status).toBe(201);
      }
      const res = await raw(
        limited.port,
        'POST',
        '/v1/shared-files:upload?thread=t&name=a',
        {},
        'x',
      );
      expect([res.status, res.json.code]).toEqual([429, 'rate_limited']);
      vi.advanceTimersByTime(UPLOAD_RATE_WINDOW_MS + 1);
      const again = await raw(
        limited.port,
        'POST',
        '/v1/shared-files:upload?thread=t&name=a',
        {},
        'x',
      );
      expect(again.status).toBe(201);
    } finally {
      await limited.close();
    }
  });

  it('answers 429 while too many uploads are buffering', async () => {
    const pending: (() => void)[] = [];
    storage.put.mockImplementation(
      (_svc: unknown, input: { path: string }) =>
        new Promise((resolve) => {
          pending.push(() => resolve({ file: file(input.path, 3), created: true }));
        }),
    );
    const inflight = Array.from({ length: UPLOAD_USER_CONCURRENCY }, () => post('thread=t&name=a'));
    await vi.waitFor(() => expect(pending).toHaveLength(UPLOAD_USER_CONCURRENCY));
    const refused = await post('thread=t&name=a');
    expect([refused.status, refused.json.code]).toEqual([429, 'rate_limited']);
    pending.forEach((release) => release());
    expect((await Promise.all(inflight)).map((r) => r.status)).toEqual(
      Array(UPLOAD_USER_CONCURRENCY).fill(201),
    );
  });

  it('keeps another tenant out: lookups are scoped to the caller and a miss is 404', async () => {
    const res = await raw(server.port, 'GET', '/v1/shared-files/uploads/t1/01ABC-a.png');
    expect([res.status, res.json.code]).toEqual([404, 'not_found']);
    expect(storage.get.mock.calls[0]?.slice(1)).toEqual([USER_A, 'uploads/t1/01ABC-a.png']);
  });
});

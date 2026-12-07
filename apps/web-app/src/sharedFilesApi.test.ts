import { ApiError } from './api';
import { sharedFileUrl, sharedFilesApi } from './sharedFilesApi';

const SHA = 'a'.repeat(64);
const fileRow = (path: string, version = 1) => ({
  path,
  size: 5,
  sha256: SHA,
  version,
  updated_at: '2025-01-02T03:04:05.000Z',
  last_actor: { kind: 'user', id: 'u1' },
});

const fetchMock = jest.fn();
const api = sharedFilesApi({
  apiUrl: 'http://api',
  ingestionUrl: 'http://i',
  getToken: () => 'tok',
});

function reply(status: number, body: unknown, headers: Record<string, string> = {}): void {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
    blob: async () => new Blob(['hello']),
  });
}

interface FakeXhr {
  method?: string;
  url?: string;
  headers: Record<string, string>;
  sent?: Blob;
  status: number;
  responseText: string;
  upload: { onprogress?: (e: { loaded: number }) => void };
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
}

let xhr: FakeXhr;

class XhrStub {
  constructor() {
    xhr = { headers: {}, status: 0, responseText: '', upload: {} };
    return new Proxy(this, {
      get: (_t, key: string) => {
        if (key === 'open') {
          return (method: string, url: string) => Object.assign(xhr, { method, url });
        }
        if (key === 'setRequestHeader') return (n: string, v: string) => (xhr.headers[n] = v);
        if (key === 'send') return (blob: Blob) => (xhr.sent = blob);
        if (key === 'abort') return () => xhr.onabort?.();
        return (xhr as unknown as Record<string, unknown>)[key];
      },
      set: (_t, key: string, value: unknown) => {
        (xhr as unknown as Record<string, unknown>)[key] = value;
        return true;
      },
    });
  }
}

beforeEach(() => {
  fetchMock.mockReset();
  (globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
  (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = XhrStub;
});

describe('sharedFileUrl', () => {
  it('encodes each segment but keeps the separators', () => {
    expect(sharedFileUrl('http://api', 'a b/c#d/é.txt')).toBe(
      'http://api/v1/shared-files/a%20b/c%23d/%C3%A9.txt',
    );
  });
});

describe('listSharedFiles', () => {
  it('sends the query and the bearer token and parses the page', async () => {
    reply(200, { files: [fileRow('a/b.txt')], nextPageToken: null });
    const page = await api.listSharedFiles({ prefix: 'a', limit: 10 });
    expect(page.files[0]?.path).toBe('a/b.txt');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/shared-files?prefix=a&limit=10');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('rejects a body that does not match the contract', async () => {
    reply(200, { files: [{ path: 'x' }], nextPageToken: null });
    await expect(api.listSharedFiles()).rejects.toThrow();
  });

  it('keeps the error code as the reason', async () => {
    reply(503, { code: 'shared_files_unavailable', message: 'x' });
    const error = (await api.listSharedFiles().catch((e: unknown) => e)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect([error.status, error.reason]).toEqual([503, 'shared_files_unavailable']);
  });

  it('rejects as unauthorized without a token', async () => {
    const anon = sharedFilesApi({ apiUrl: 'http://api', ingestionUrl: 'x', getToken: () => null });
    await expect(anon.listSharedFiles()).rejects.toMatchObject({ code: 'unauthorized' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('listAllSharedFiles', () => {
  it('follows nextPageToken to the last page', async () => {
    reply(200, { files: [fileRow('a')], nextPageToken: 'tok2' });
    reply(200, { files: [fileRow('b')], nextPageToken: null });
    const files = await api.listAllSharedFiles('p');
    expect(files.map((f) => f.path)).toEqual(['a', 'b']);
    expect((fetchMock.mock.calls[1] as [string])[0]).toContain('pageToken=tok2');
    expect((fetchMock.mock.calls[1] as [string])[0]).toContain('prefix=p');
  });
});

describe('uploadChatAttachment', () => {
  const finish = (status: number, body: unknown): void => {
    xhr.status = status;
    xhr.responseText = JSON.stringify(body);
    xhr.onload?.();
  };

  it('posts the bytes with the thread, name and type and parses the file', async () => {
    const file = new File(['hello'], 'a b.png', { type: 'image/png' });
    const progress = jest.fn();
    const done = api.uploadChatAttachment('T1', file, { onProgress: progress });
    expect(xhr.method).toBe('POST');
    expect(xhr.url).toBe('http://api/v1/shared-files:upload?thread=T1&name=a+b.png');
    expect(xhr.headers).toEqual({ Authorization: 'Bearer tok', 'Content-Type': 'image/png' });
    expect(xhr.sent).toBe(file);
    xhr.upload.onprogress?.({ loaded: 2 });
    expect(progress).toHaveBeenCalledWith(2, 5);
    finish(201, fileRow('uploads/T1/01J-a b.png'));
    await expect(done).resolves.toMatchObject({ path: 'uploads/T1/01J-a b.png', version: 1 });
  });

  it('labels a file without a type as application/octet-stream', () => {
    void api.uploadChatAttachment('T1', new File(['x'], 'a'));
    expect(xhr.headers['Content-Type']).toBe('application/octet-stream');
  });

  it('rejects a refusal with its status and reason', async () => {
    const done = api.uploadChatAttachment('T1', new File(['x'], 'a'));
    finish(507, { code: 'quota_exceeded', message: 'm' });
    await expect(done).rejects.toMatchObject({ status: 507, reason: 'quota_exceeded' });
  });
});

describe('uploadSharedFile', () => {
  const blob = new Blob(['hello'], { type: 'text/plain' });

  it('creates with If-None-Match and reports progress', async () => {
    const progress = jest.fn();
    const done = api.uploadSharedFile('docs/a b.txt', blob, { onProgress: progress });
    expect(xhr.method).toBe('PUT');
    expect(xhr.url).toBe('http://api/v1/shared-files/docs/a%20b.txt');
    expect(xhr.headers).toMatchObject({
      'If-None-Match': '*',
      Authorization: 'Bearer tok',
      'Content-Type': 'text/plain',
    });
    xhr.upload.onprogress?.({ loaded: 2 });
    xhr.status = 201;
    xhr.responseText = JSON.stringify(fileRow('docs/a b.txt'));
    xhr.onload?.();
    await expect(done).resolves.toMatchObject({ path: 'docs/a b.txt', version: 1 });
    expect(progress.mock.calls).toEqual([
      [2, 5],
      [5, 5],
    ]);
  });

  it('overwrites with If-Match', async () => {
    const done = api.uploadSharedFile('a.txt', blob, { replaceVersion: 3 });
    expect(xhr.headers['If-Match']).toBe('"3"');
    expect(xhr.headers['If-None-Match']).toBeUndefined();
    xhr.status = 200;
    xhr.responseText = JSON.stringify(fileRow('a.txt', 4));
    xhr.onload?.();
    await expect(done).resolves.toMatchObject({ version: 4 });
  });

  it('rejects a 412 with the version_mismatch reason', async () => {
    const done = api.uploadSharedFile('a.txt', blob);
    xhr.status = 412;
    xhr.responseText = JSON.stringify({ code: 'version_mismatch', message: 'stale' });
    xhr.onload?.();
    await expect(done).rejects.toMatchObject({ status: 412, reason: 'version_mismatch' });
  });

  it('rejects with status 0 on a network error and on abort', async () => {
    const failed = api.uploadSharedFile('a.txt', blob);
    xhr.onerror?.();
    await expect(failed).rejects.toMatchObject({ status: 0 });
    const controller = new AbortController();
    const aborted = api.uploadSharedFile('a.txt', blob, { signal: controller.signal });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ status: 0, reason: 'aborted' });
  });

  it.each([
    [401, 'step_up_required', 'step_up_required'],
    [403, 'user_not_provisioned', 'not_provisioned'],
    [503, 'auth_unavailable', 'auth_unavailable'],
  ])('classifies a %i %s like a fetch call does', async (status, serverCode, code) => {
    const body = { code: serverCode, message: 'm' };
    reply(status, body);
    const fetched = (await api.listSharedFiles().catch((e: unknown) => e)) as ApiError;
    const done = api.uploadSharedFile('a.txt', blob);
    xhr.status = status;
    xhr.responseText = JSON.stringify(body);
    xhr.onload?.();
    const uploaded = (await done.catch((e: unknown) => e)) as ApiError;
    expect(fetched.code).toBe(code);
    expect([uploaded.status, uploaded.code, uploaded.reason]).toEqual([
      fetched.status,
      fetched.code,
      fetched.reason,
    ]);
  });
});

describe('moveSharedFile', () => {
  const sent = (): [string, RequestInit] => fetchMock.mock.calls[0] as [string, RequestInit];

  it('posts from, to and the expected version', async () => {
    reply(200, fileRow('b/a.txt', 2));
    await api.moveSharedFile('a.txt', 'b/a.txt', 1);
    const [url, init] = sent();
    expect(url).toBe('http://api/v1/shared-files:move');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body as string)).toEqual({
      from: 'a.txt',
      to: 'b/a.txt',
      expected_version: 1,
    });
  });

  it('omits expected_version when not given and resolves the parsed row', async () => {
    reply(200, fileRow('b/a.txt', 2));
    await expect(api.moveSharedFile('a.txt', 'b/a.txt')).resolves.toMatchObject({
      path: 'b/a.txt',
      version: 2,
    });
    expect(JSON.parse(sent()[1].body as string)).toEqual({ from: 'a.txt', to: 'b/a.txt' });
  });

  it.each([
    [412, 'version_mismatch'],
    [409, 'exists'],
    [400, 'invalid_path'],
  ])('rejects a %i with reason %s', async (status, code) => {
    reply(status, { code, message: 'x' });
    await expect(api.moveSharedFile('a', 'b')).rejects.toMatchObject({ status, reason: code });
  });
});

describe('downloadSharedFile and deleteSharedFile', () => {
  it('downloads the bytes with the last segment as the name', async () => {
    reply(200, null);
    const file = await api.downloadSharedFile('docs/a.txt');
    expect(file.name).toBe('a.txt');
    expect(file.blob.size).toBe(5);
    expect(file.version).toBeUndefined();
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe('http://api/v1/shared-files/docs/a.txt');
  });

  it('reads the version of the bytes from the ETag', async () => {
    reply(200, null, { etag: '"7"' });
    expect((await api.downloadSharedFile('docs/a.txt')).version).toBe(7);
  });

  it('deletes, sending If-Match only when a version is given', async () => {
    reply(204, null);
    await api.deleteSharedFile('a.txt', 2);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/shared-files/a.txt');
    expect(init.method).toBe('DELETE');
    expect((init.headers as Record<string, string>)['If-Match']).toBe('"2"');
    reply(204, null);
    await api.deleteSharedFile('a.txt');
    const second = fetchMock.mock.calls[1] as [string, RequestInit];
    expect((second[1].headers as Record<string, string>)['If-Match']).toBeUndefined();
  });
});

describe('batchDeleteSharedFiles', () => {
  const items = [{ path: 'a.txt', version: 2 }, { path: 'b/c.txt' }];

  it('posts the items with the bearer token and parses the per-item results', async () => {
    const results = [
      { path: 'a.txt', status: 'stale' },
      { path: 'b/c.txt', status: 'deleted' },
    ];
    reply(200, { results });
    await expect(api.batchDeleteSharedFiles(items)).resolves.toEqual({ results });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://api/v1/shared-files:batchDelete');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer tok',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(init.body as string)).toEqual({ items });
  });

  it('rejects a refusal with its status and reason', async () => {
    reply(400, { code: 'invalid_request', message: 'x' });
    await expect(api.batchDeleteSharedFiles(items)).rejects.toMatchObject({
      status: 400,
      reason: 'invalid_request',
    });
  });
});

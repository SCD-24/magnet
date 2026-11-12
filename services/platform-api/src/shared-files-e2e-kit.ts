/**
 * Shared helpers of the shared-folder end-to-end suites (issue #190): constants, request
 * helpers and direct database / bucket probes over a started {@link S3Harness}.
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import { Readable } from 'node:stream';
import { withUserContext } from '@magnet/db';
import { S3_ENV_VARS, integrationRequired, s3Env, startHarness } from './shared-files-harness.js';
import type { S3Harness } from './shared-files-harness.js';
import type { Client } from '@connectrpc/connect';
import type { Computer } from '@magnet/guard-proto';
import { describe, it, vi } from 'vitest';

export const databaseUrl = process.env['DATABASE_URL'];
export const settings = s3Env();
export const configured = databaseUrl !== undefined && settings !== undefined;

export const KIB = 1024;
export const MIB = KIB * KIB;
const MAX_FILE_MIB = 100;
export const MAX_FILE_BYTES = MAX_FILE_MIB * MIB;
const BIG_QUOTA_MIB = 1024;
export const BIG_QUOTA_BYTES = BIG_QUOTA_MIB * MIB;
export const QUOTA_BYTES = 1000;
export const STREAM_DEADLINE_MS = 2000;
export const STORE_TIMEOUT_MS = 2000;
export const SLOW_TEST_MS = 180_000;
export const ULID_PART = '[0-7][0-9A-HJKMNP-TV-Z]{25}';
export const HTTP = {
  ok: 200,
  created: 201,
  noContent: 204,
  badRequest: 400,
  forbidden: 403,
  notFound: 404,
  conflict: 409,
  tooLarge: 413,
  preconditionFailed: 412,
  internal: 500,
  unavailable: 503,
  insufficientStorage: 507,
} as const;

export interface FileJson {
  path: string;
  size: number;
  sha256: string;
  version: number;
  updated_at: string;
  last_actor: { kind: string; id: string };
}

export interface FileRow {
  path: string;
  object_key: string;
  size_bytes: number;
  version: number;
  updated_by: string;
}

export interface EventRow {
  type: string;
  source: string;
  trust: string;
  agent_id: string | null;
}

export interface Raw {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

/** Hex SHA-256 of a body. */
export const sha256 = (body: Buffer | string): string =>
  createHash('sha256').update(body).digest('hex');
/** Resolve after `ms` milliseconds. */
export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Request as user a or b with a bearer token (path as given to fetch). */
export const call = (
  x: S3Harness,
  as: 'a' | 'b',
  method: string,
  path: string,
  init: { body?: string | Buffer; headers?: Record<string, string> } = {},
): Promise<Response> =>
  fetch(`${x.base}${path}`, {
    method,
    headers: { authorization: `Bearer good-${as}`, ...init.headers },
    // Cast: @types/node types Buffer/Uint8Array as ArrayBufferLike-backed (incl. SharedArrayBuffer); the body type of Node fetch RequestInit (BufferSource = ArrayBufferView<ArrayBuffer>) rejects that, though fetch accepts it at runtime. Remove when @types/node and that BufferSource align.
    ...(init.body === undefined ? {} : { body: init.body as RequestInit['body'] }),
  });
/** PUT a file as user a. */
export const put = (x: S3Harness, path: string, body: string | Buffer, headers = {}) =>
  call(x, 'a', 'PUT', `/v1/shared-files/${path}`, { body, headers });
/** Parse a response body as JSON. */
export const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
/** The `code` of a JSON error response. */
export const code = async (res: Response): Promise<string> =>
  (await json<{ code: string }>(res)).code;

/** Collect a response into status, headers and text. */
const collect = (res: http.IncomingMessage, resolve: (r: Raw) => void): void => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () =>
    resolve({
      status: res.statusCode ?? 0,
      headers: res.headers,
      text: Buffer.concat(chunks).toString('utf8'),
    }),
  );
};

/** Request with the path exactly as written (fetch would collapse `..`). */
export const raw = (
  x: S3Harness,
  method: string,
  path: string,
  opts: { as?: 'a' | 'b'; headers?: http.OutgoingHttpHeaders; body?: Readable | Buffer } = {},
): Promise<Raw> =>
  new Promise((resolve, reject) => {
    const headers = { authorization: `Bearer good-${opts.as ?? 'a'}`, ...opts.headers };
    const { port } = new URL(x.base);
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) =>
      collect(res, resolve),
    );
    req.on('error', reject);
    if (opts.body instanceof Readable) opts.body.pipe(req);
    else req.end(opts.body);
  });

/** Rows of a tenant's folder, read through RLS. */
export const rows = (x: S3Harness, user: string, like = '%'): Promise<FileRow[]> =>
  withUserContext(x.admin, user, async (c) => {
    const res = await c.query<FileRow>(
      `SELECT path, object_key, size_bytes, version, updated_by FROM computer.shared_file
        WHERE user_id = $1 AND path LIKE $2 ORDER BY path`,
      [user, like],
    );
    return res.rows;
  });
/** The one row at `path`; throws when absent. */
export const rowOf = async (x: S3Harness, user: string, path: string): Promise<FileRow> => {
  const [row] = await rows(x, user, path);
  if (!row) throw new Error(`no row for ${path}`);
  return row;
};
/** The tenant's shared_file.* events that name `path`, oldest first. */
export const eventsFor = (x: S3Harness, user: string, path: string): Promise<EventRow[]> =>
  withUserContext(x.admin, user, async (c) => {
    const res = await c.query<EventRow>(
      `SELECT type, source, trust, agent_id FROM event_log.event
        WHERE user_id = $1 AND type LIKE 'shared_file.%'
          AND (payload->>'path' = $2 OR payload->>'to' = $2 OR payload->>'from' = $2)
        ORDER BY id`,
      [user, path],
    );
    return res.rows;
  });
/** Remove everything a user has, through the API, so the next test starts empty. */
export const wipe = async (x: S3Harness): Promise<void> => {
  for (const row of await rows(x, x.userA)) {
    await call(x, 'a', 'DELETE', `/v1/shared-files/${row.path}`);
  }
};
/** HEAD one object as the bucket's root user; returns the HTTP status. */
export const head = async (x: S3Harness, key: string): Promise<number> =>
  (await x.object('HEAD', key)).status;
/** Poll until `predicate` holds or the stream deadline passes. */
export const waitFor = async (predicate: () => boolean, what: string): Promise<void> => {
  const started = Date.now();
  const pollMs = 20;
  while (!predicate()) {
    if (Date.now() - started > STREAM_DEADLINE_MS) throw new Error(`timed out waiting: ${what}`);
    await sleep(pollMs);
  }
};

/** Number of the given object keys still present in the bucket. */
export const live = async (x: S3Harness, keys: string[]): Promise<number> => {
  const statuses = await Promise.all(keys.map((k) => head(x, k)));
  return statuses.filter((s) => s === HTTP.ok).length;
};

/** `bytes` of generated data in 1 MiB chunks, with the running sha256 of what was produced. */
export const generated = (bytes: number): { stream: Readable; digest: () => string } => {
  const hash = createHash('sha256');
  const block = Buffer.alloc(MIB, 'z');
  let left = bytes;
  const stream = new Readable({
    read() {
      if (left <= 0) return void this.push(null);
      const part = left >= MIB ? block : block.subarray(0, left);
      left -= part.length;
      hash.update(part);
      this.push(part);
    },
  });
  return { stream, digest: () => hash.copy().digest('hex') };
};

/** Under REQUIRE_INTEGRATION_SERVICES=1 a missing service fails the suite instead of skipping it. */
export function failWhenServicesRequiredButMissing(): void {
  if (configured || !integrationRequired()) return;
  describe('shared folder end to end (services required)', () => {
    it('has DATABASE_URL and the SHARED_FILES_S3_* variables', () => {
      throw new Error(
        `REQUIRE_INTEGRATION_SERVICES=1 but DATABASE_URL or ${S3_ENV_VARS.join(', ')} is unset`,
      );
    });
  });
}

/** A Computer Runtime client that records every call and fails it: the folder must not need the VM. */
export function computerStub(): {
  computer: Client<typeof Computer>;
  calls: ReturnType<typeof vi.fn>;
} {
  const calls = vi.fn();
  const computer = new Proxy(
    {},
    {
      get:
        (_target, method) =>
        (...args: unknown[]) => {
          calls(String(method), args);
          return Promise.reject(new Error('the shared folder must not touch the computer VM'));
        },
    },
  ) as Client<typeof Computer>;
  return { computer, calls };
}

/** Two harnesses on real Postgres + MinIO: `h` with a generous quota, `q` with a 1000 B one. */
export async function startPair(
  computer?: Client<typeof Computer>,
): Promise<{ h: S3Harness; q: S3Harness }> {
  const h = await startHarness(databaseUrl ?? '', BIG_QUOTA_BYTES, {
    store: 's3',
    requestTimeoutMs: STORE_TIMEOUT_MS,
    ...(computer ? { computer } : {}),
  });
  const q = await startHarness(databaseUrl ?? '', QUOTA_BYTES, { store: 's3' });
  return { h, q };
}

/** Empty the tenants' folders, clear injected faults and record uploaded keys into `puts`. */
export async function resetPair(pair: S3Harness[], puts: string[]): Promise<void> {
  puts.length = 0;
  for (const x of pair) {
    for (const user of [x.userA, x.userB]) {
      await withUserContext(x.admin, user, async (c) => {
        await c.query('DELETE FROM computer.shared_file WHERE user_id = $1', [user]);
        await c.query('DELETE FROM computer.shared_file_tombstone WHERE user_id = $1', [user]);
      });
    }
    Object.assign(x.faults, { failPut: false, failGet: false, failDelete: false });
    x.faults.afterPut = (key) => Promise.resolve(void puts.push(key));
    x.orphans.length = 0;
  }
}

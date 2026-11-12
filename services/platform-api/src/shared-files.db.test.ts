/**
 * Shared-files API end to end over real Postgres RLS (in-memory object store).
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it. It runs in the DB CI
 * job (issue #126).
 */
import { withUserContext } from '@magnet/db';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './shared-files-harness.js';
import type { Harness } from './shared-files-harness.js';

const databaseUrl = process.env.DATABASE_URL;
const QUOTA_BYTES = 1000;
const STREAM_DEADLINE_MS = 2000;
const FILE_BYTES = 600;
const SETUP_DEADLINE_MS = 30_000;
const LISTEN_POLL_MS = 50;
const STREAM_TEST_TIMEOUT_MS = SETUP_DEADLINE_MS * 2;
/** This harness's hub only: other files' hubs run the same LISTEN, so match by application_name. */
const LISTEN_ACTIVE_SQL = `SELECT 1 FROM pg_stat_activity
  WHERE query = 'LISTEN event_log' AND state = 'idle' AND application_name = $1`;

interface FileJson {
  path: string;
  size: number;
  sha256: string;
  version: number;
  updated_at: string;
  last_actor: { kind: string; id: string };
}

interface EventRow {
  type: string;
  source: string;
  trust: string;
}

describe.skipIf(databaseUrl === undefined)('shared files API (requires DATABASE_URL)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness(databaseUrl ?? '', QUOTA_BYTES);
  });
  afterAll(async () => {
    await h.close();
  });

  const call = (
    method: string,
    path: string,
    init: { body?: string | Buffer; headers?: Record<string, string> } = {},
  ): Promise<Response> =>
    fetch(`${h.base}${path}`, {
      method,
      headers: { authorization: 'Bearer good-a', ...init.headers },
      // Cast: @types/node types Buffer/Uint8Array as ArrayBufferLike-backed (incl. SharedArrayBuffer); the body type of Node fetch RequestInit (BufferSource = ArrayBufferView<ArrayBuffer>) rejects that, though fetch accepts it at runtime. Remove when @types/node and that BufferSource align.
      ...(init.body === undefined ? {} : { body: init.body as RequestInit['body'] }),
    });

  const fileEvents = (): Promise<EventRow[]> =>
    withUserContext(h.admin, h.userA, async (c) => {
      const res = await c.query<EventRow>(
        `SELECT type, source, trust FROM event_log.event
          WHERE user_id = $1 AND type LIKE 'shared_file.%' ORDER BY id`,
        [h.userA],
      );
      return res.rows;
    });

  it('round-trips upload, list, download, move and delete with one audit event each', async () => {
    const put = await call('PUT', '/v1/shared-files/docs/a.txt', {
      body: 'hello',
      headers: { 'content-type': 'text/plain' },
    });
    expect(put.status).toBe(201);
    expect(put.headers.get('etag')).toBe('"1"');
    const created = (await put.json()) as FileJson;
    expect(created).toMatchObject({ path: 'docs/a.txt', size: 5, version: 1 });
    expect(created.last_actor).toEqual({ kind: 'user', id: h.userA });

    const listed = await call('GET', '/v1/shared-files?prefix=docs');
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ files: [created], nextPageToken: null });

    const got = await call('GET', '/v1/shared-files/docs/a.txt');
    expect(got.status).toBe(200);
    expect(await got.text()).toBe('hello');
    expect(got.headers.get('content-type')).toBe('text/plain');
    expect(got.headers.get('content-disposition')).toMatch(/^attachment; filename="a\.txt"/);
    expect(got.headers.get('x-content-type-options')).toBe('nosniff');

    const stale = await call('PUT', '/v1/shared-files/docs/a.txt', {
      body: 'x',
      headers: { 'if-match': '"7"' },
    });
    expect(stale.status).toBe(412);
    expect(((await stale.json()) as { code: string }).code).toBe('version_mismatch');
    const updated = await call('PUT', '/v1/shared-files/docs/a.txt', {
      body: 'hello world',
      headers: { 'if-match': '"1"' },
    });
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as FileJson).version).toBe(2);

    await call('PUT', '/v1/shared-files/docs/taken.txt', { body: 't' });
    const clash = await call('POST', '/v1/shared-files:move', {
      body: JSON.stringify({ from: 'docs/a.txt', to: 'docs/taken.txt' }),
    });
    expect(clash.status).toBe(409);
    expect(((await clash.json()) as { code: string }).code).toBe('exists');
    const moved = await call('POST', '/v1/shared-files:move', {
      body: JSON.stringify({ from: 'docs/a.txt', to: 'moved/b.txt', expected_version: 2 }),
    });
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as FileJson).path).toBe('moved/b.txt');
    expect((await call('GET', '/v1/shared-files/docs/a.txt')).status).toBe(404);
    expect(await (await call('GET', '/v1/shared-files/moved/b.txt')).text()).toBe('hello world');

    const wrong = await call('DELETE', '/v1/shared-files/moved/b.txt', {
      headers: { 'if-match': '"99"' },
    });
    expect(wrong.status).toBe(412);
    expect((await call('DELETE', '/v1/shared-files/moved/b.txt')).status).toBe(204);
    expect((await call('DELETE', '/v1/shared-files/docs/taken.txt')).status).toBe(204);
    expect((await call('GET', '/v1/shared-files/moved/b.txt')).status).toBe(404);
    expect(h.store.objects.size).toBe(0);

    const events = await fileEvents();
    expect(events.map((e) => e.type)).toEqual([
      'shared_file.created',
      'shared_file.updated',
      'shared_file.created',
      'shared_file.moved',
      'shared_file.deleted',
      'shared_file.deleted',
    ]);
    for (const e of events) expect(e).toMatchObject({ trust: 'user', source: 'platform-api' });
  });

  it('answers 507 quota_exceeded beyond the per-user quota and lets an overwrite fit', async () => {
    const big = Buffer.alloc(FILE_BYTES, 1);
    expect((await call('PUT', '/v1/shared-files/q/one.bin', { body: big })).status).toBe(201);
    const over = await call('PUT', '/v1/shared-files/q/two.bin', { body: big });
    expect(over.status).toBe(507);
    expect(((await over.json()) as { code: string }).code).toBe('quota_exceeded');
    expect((await call('PUT', '/v1/shared-files/q/one.bin', { body: big })).status).toBe(200);
    expect((await call('DELETE', '/v1/shared-files/q/one.bin')).status).toBe(204);
  });

  it('answers 201 when a deleted path is uploaded again, past the deleted version', async () => {
    expect((await call('PUT', '/v1/shared-files/r/again.txt', { body: 'x' })).status).toBe(201);
    expect((await call('DELETE', '/v1/shared-files/r/again.txt')).status).toBe(204);
    const again = await call('PUT', '/v1/shared-files/r/again.txt', { body: 'y' });
    expect(again.status).toBe(201);
    expect(again.headers.get('etag')).toBe('"2"');
    expect((await call('DELETE', '/v1/shared-files/r/again.txt')).status).toBe(204);
  });

  it('pages lists with an opaque token', async () => {
    for (const name of ['p/1', 'p/2', 'p/3']) {
      await call('PUT', `/v1/shared-files/${name}`, { body: 'x' });
    }
    const first = (await (await call('GET', '/v1/shared-files?prefix=p&limit=2')).json()) as {
      files: FileJson[];
      nextPageToken: string | null;
    };
    expect(first.files.map((f) => f.path)).toEqual(['p/1', 'p/2']);
    expect(first.nextPageToken).not.toBeNull();
    const next = `/v1/shared-files?prefix=p&limit=2&pageToken=${first.nextPageToken ?? ''}`;
    const second = (await (await call('GET', next)).json()) as {
      files: FileJson[];
      nextPageToken: string | null;
    };
    expect(second.files.map((f) => f.path)).toEqual(['p/3']);
    expect(second.nextPageToken).toBeNull();
    for (const name of ['p/1', 'p/2', 'p/3']) await call('DELETE', `/v1/shared-files/${name}`);
  });

  /** The hub runs LISTEN asynchronously; a NOTIFY sent before it is active would be lost. */
  const listenActive = async (): Promise<boolean> =>
    (await h.admin.query(LISTEN_ACTIVE_SQL, [`shared-files-stream-${h.userA}`])).rowCount !== 0;

  const untilListening = async (): Promise<void> => {
    const started = Date.now();
    while (!(await listenActive())) {
      if (Date.now() - started > SETUP_DEADLINE_MS) throw new Error('LISTEN never became active');
      await new Promise((resolve) => setTimeout(resolve, LISTEN_POLL_MS));
    }
  };

  it(
    'streams shared_file.created to the owner within 2 s of an upload',
    async () => {
      const ws = new WebSocket(h.wsUrl);
      await new Promise((resolve) => ws.once('open', resolve));
      const frames: { type: string; event?: { type: string } }[] = [];
      ws.on('message', (d) => frames.push(JSON.parse(String(d))));
      ws.send(JSON.stringify({ type: 'auth', token: 'good-a' }));
      await waitFor(() => frames.some((f) => f.type === 'ready'), SETUP_DEADLINE_MS);
      await untilListening();
      await call('PUT', '/v1/shared-files/s/stream.txt', { body: 'x' });
      await waitFor(() => frames.some((f) => f.event?.type === 'shared_file.created'));
      ws.close();
      await call('DELETE', '/v1/shared-files/s/stream.txt');
    },
    STREAM_TEST_TIMEOUT_MS,
  );
});

/** Poll until `predicate` holds, failing after `deadlineMs` (default: the 2 s stream deadline). */
async function waitFor(
  predicate: () => boolean,
  deadlineMs: number = STREAM_DEADLINE_MS,
): Promise<void> {
  const started = Date.now();
  const pollMs = 20;
  while (!predicate()) {
    if (Date.now() - started > deadlineMs) throw new Error('timed out waiting for frame');
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

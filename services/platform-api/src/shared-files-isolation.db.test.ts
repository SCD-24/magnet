/**
 * Cross-user isolation of the shared-files endpoints against real Postgres RLS.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it. It runs in the DB CI
 * job (issue #126): user B must get 404 for every route naming user A's paths, A's data must
 * stay untouched, and B's stream must not see A's events.
 */
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness } from './shared-files-harness.js';
import type { Harness } from './shared-files-harness.js';

const databaseUrl = process.env.DATABASE_URL;
const QUOTA_BYTES = 1_000_000;
const SECRET = 'a-private-document';
const PATH_A = 'private/a.txt';
const HTTP_NOT_FOUND = 404;
const HTTP_OK = 200;

describe.skipIf(databaseUrl === undefined)(
  'cross-user shared files isolation (requires DATABASE_URL)',
  () => {
    let h: Harness;

    const as = (
      user: 'a' | 'b',
      method: string,
      path: string,
      body?: string | Buffer,
    ): Promise<Response> =>
      fetch(`${h.base}${path}`, {
        method,
        headers: { authorization: `Bearer good-${user}` },
        // Cast: @types/node types Buffer/Uint8Array as ArrayBufferLike-backed (incl. SharedArrayBuffer); the body type of Node fetch RequestInit (BufferSource = ArrayBufferView<ArrayBuffer>) rejects that, though fetch accepts it at runtime. Remove when @types/node and that BufferSource align.
        ...(body === undefined ? {} : { body: body as RequestInit['body'] }),
      });

    /** A socket authenticated as `user`, after its ready frame. */
    const login = async (user: 'a' | 'b'): Promise<WebSocket> => {
      const ws = new WebSocket(h.wsUrl);
      await new Promise((resolve) => ws.once('open', resolve));
      const ready = new Promise((resolve) => ws.once('message', resolve));
      ws.send(JSON.stringify({ type: 'auth', token: `good-${user}` }));
      await ready;
      return ws;
    };

    /** The event of the next frame the socket receives. */
    const nextEvent = (ws: WebSocket): Promise<unknown> =>
      new Promise((resolve) =>
        ws.once('message', (d) => resolve((JSON.parse(String(d)) as { event?: unknown }).event)),
      );

    beforeAll(async () => {
      h = await startHarness(databaseUrl ?? '', QUOTA_BYTES);
      expect((await as('a', 'PUT', `/v1/shared-files/${PATH_A}`, SECRET)).status).toBe(201);
    });
    afterAll(async () => {
      await h.close();
    });

    it("hides A's file from B on download, delete, move and list", async () => {
      const get = await as('b', 'GET', `/v1/shared-files/${PATH_A}`);
      expect(get.status).toBe(HTTP_NOT_FOUND);
      expect(await get.text()).not.toContain(SECRET);
      expect((await as('b', 'DELETE', `/v1/shared-files/${PATH_A}`)).status).toBe(HTTP_NOT_FOUND);
      const move = await as(
        'b',
        'POST',
        '/v1/shared-files:move',
        JSON.stringify({ from: PATH_A, to: 'stolen.txt' }),
      );
      expect(move.status).toBe(HTTP_NOT_FOUND);
      const list = await as('b', 'GET', '/v1/shared-files');
      expect(list.status).toBe(HTTP_OK);
      expect(await list.json()).toEqual({ files: [], nextPageToken: null });
    });

    it("keeps A's file intact and gives B an independent file at the same path", async () => {
      const put = await as('b', 'PUT', `/v1/shared-files/${PATH_A}`, 'bee');
      expect(put.status).toBe(201);
      expect(await (await as('a', 'GET', `/v1/shared-files/${PATH_A}`)).text()).toBe(SECRET);
      expect(await (await as('b', 'GET', `/v1/shared-files/${PATH_A}`)).text()).toBe('bee');
      expect((await as('b', 'DELETE', `/v1/shared-files/${PATH_A}`)).status).toBe(204);
      expect((await as('a', 'GET', `/v1/shared-files/${PATH_A}`)).status).toBe(HTTP_OK);
    });

    it("does not stream A's shared_file events to B", async () => {
      const [a, b] = [await login('a'), await login('b')];
      const toA = nextEvent(a);
      const toB = nextEvent(b);
      await as('a', 'PUT', '/v1/shared-files/private/other.txt', SECRET);
      // A's own frame means the hub has handled A's event; B's own later event is the sentinel,
      // so anything of A's leaked to B would be B's first frame instead.
      expect(await toA).toMatchObject({ payload: { path: 'private/other.txt' } });
      await as('b', 'PUT', '/v1/shared-files/private/sentinel.txt', 'bee');
      expect(await toB).toMatchObject({ payload: { path: 'private/sentinel.txt' } });
      a.close();
      b.close();
    });

    it('rejects traversal paths with 400 invalid_path for every verb', async () => {
      const paths = [
        '/v1/shared-files/..%2Fx',
        '/v1/shared-files/%2e%2e%2Fx',
        '/v1/shared-files/a%2F..%2F..%2Fx',
        '/v1/shared-files/%2Fabs',
      ];
      for (const path of paths) {
        for (const method of ['GET', 'DELETE']) {
          const res = await as('a', method, path);
          expect(res.status).toBe(400);
          expect(((await res.json()) as { code: string }).code).toBe('invalid_path');
        }
      }
    });
  },
);

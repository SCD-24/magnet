/**
 * Shared folder end to end over real Postgres (RLS) and a real MinIO bucket (issue #190): the
 * actual routes, the actual SigV4 object store and the actual event stream. Failure modes,
 * quotas and size limits live in `shared-files-s3-limits.db.test.ts`.
 *
 * Needs a migrated Postgres (`DATABASE_URL`) and a MinIO with the private `magnet-shared` bucket
 * (`SHARED_FILES_S3_ENDPOINT`, `_ACCESS_KEY`, `_SECRET_KEY`). Without them the suite is skipped
 * cleanly; with `REQUIRE_INTEGRATION_SERVICES=1` a missing variable fails it instead.
 */
import { randomBytes } from 'node:crypto';
import { SHARED_BUCKET, putSharedFile, withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  HTTP,
  KIB,
  ULID_PART,
  call,
  code,
  computerStub,
  configured,
  eventsFor,
  failWhenServicesRequiredButMissing,
  head,
  json,
  put,
  raw,
  resetPair,
  rowOf,
  rows,
  settings,
  sha256,
  startPair,
  waitFor,
  wipe,
} from './shared-files-e2e-kit.js';
import type { FileJson } from './shared-files-e2e-kit.js';
import type { S3Harness } from './shared-files-harness.js';

failWhenServicesRequiredButMissing();

describe.skipIf(!configured)('shared folder end to end (Postgres + MinIO)', () => {
  let h: S3Harness;
  let q: S3Harness;
  const { computer, calls: computerCalls } = computerStub();
  const puts: string[] = [];

  beforeAll(async () => {
    ({ h, q } = await startPair(computer));
  });
  afterAll(async () => {
    await Promise.all([h?.close(), q?.close()]);
  });
  beforeEach(() => resetPair([h, q], puts));

  it('round-trips upload, list, download, replace, move and delete with the bytes in MinIO', async () => {
    const body = randomBytes(300 * KIB);
    const created = await put(h, 'rt/doc.bin', body, { 'content-type': 'application/pdf' });
    expect(created.status).toBe(HTTP.created);
    const createdText = await created.text();
    const file = JSON.parse(createdText) as FileJson;
    expect(file).toMatchObject({ path: 'rt/doc.bin', size: body.length, version: 1 });
    expect(file.sha256).toBe(sha256(body));

    const row1 = await rowOf(h, h.userA, 'rt/doc.bin');
    expect(row1.object_key).toMatch(new RegExp(`^${h.userA}/${ULID_PART}$`));
    expect(await head(h, row1.object_key)).toBe(HTTP.ok);

    const listed = await call(h, 'a', 'GET', '/v1/shared-files?prefix=rt');
    const listText = await listed.text();
    expect(JSON.parse(listText)).toEqual({ files: [file], nextPageToken: null });

    const got = await call(h, 'a', 'GET', '/v1/shared-files/rt/doc.bin');
    expect(got.status).toBe(HTTP.ok);
    expect(got.headers.get('content-type')).toBe('application/pdf');
    expect(sha256(Buffer.from(await got.arrayBuffer()))).toBe(sha256(body));

    // Replace: a new object under a new key, the superseded object removed.
    const bytes2 = randomBytes(10 * KIB);
    const replaced = await put(h, 'rt/doc.bin', bytes2, { 'if-match': '"1"' });
    expect(replaced.status).toBe(HTTP.ok);
    const row2 = await rowOf(h, h.userA, 'rt/doc.bin');
    expect(row2).toMatchObject({ version: 2, size_bytes: bytes2.length });
    expect(row2.object_key).not.toBe(row1.object_key);
    expect(await head(h, row1.object_key)).toBe(HTTP.notFound);
    expect(await head(h, row2.object_key)).toBe(HTTP.ok);
    const again = await call(h, 'a', 'GET', '/v1/shared-files/rt/doc.bin');
    expect(sha256(Buffer.from(await again.arrayBuffer()))).toBe(sha256(bytes2));

    // Move: metadata only, the object stays where it is.
    const moved = await call(h, 'a', 'POST', '/v1/shared-files:move', {
      body: JSON.stringify({ from: 'rt/doc.bin', to: 'rt/moved/doc.bin', expected_version: 2 }),
    });
    expect(moved.status).toBe(HTTP.ok);
    const movedText = await moved.text();
    expect((await rowOf(h, h.userA, 'rt/moved/doc.bin')).object_key).toBe(row2.object_key);
    expect(await head(h, row2.object_key)).toBe(HTTP.ok);
    expect((await call(h, 'a', 'GET', '/v1/shared-files/rt/doc.bin')).status).toBe(HTTP.notFound);

    // Delete: the row and the object are gone; the root credentials see no object either.
    const del = await call(h, 'a', 'DELETE', '/v1/shared-files/rt/moved/doc.bin');
    expect(del.status).toBe(HTTP.noContent);
    expect(await head(h, row2.object_key)).toBe(HTTP.notFound);
    expect(await rows(h, h.userA, 'rt/%')).toEqual([]);

    // Object keys never reach a client.
    const keyPart = (k: string): string => k.slice(k.indexOf('/') + 1);
    for (const text of [createdText, listText, movedText]) {
      for (const k of [row1.object_key, row2.object_key]) expect(text).not.toContain(keyPart(k));
    }
    for (const res of [created, listed, got, moved]) {
      expect(JSON.stringify([...res.headers])).not.toContain(keyPart(row1.object_key));
    }
  });

  it('keeps the bucket private and serves downloads itself, never by redirect or presigned URL', async () => {
    await put(h, 'priv/secret.txt', 'top secret');
    const { object_key: key } = await rowOf(h, h.userA, 'priv/secret.txt');
    const direct = `${settings?.endpoint ?? ''}/${SHARED_BUCKET}/${key}`;
    expect((await fetch(direct)).status).toBe(HTTP.forbidden);
    expect((await fetch(direct, { method: 'HEAD' })).status).toBe(HTTP.forbidden);
    expect((await fetch(`${settings?.endpoint ?? ''}/${SHARED_BUCKET}/`)).status).toBe(
      HTTP.forbidden,
    );

    const got = await raw(h, 'GET', '/v1/shared-files/priv/secret.txt');
    expect(got.status).toBe(HTTP.ok);
    expect(got.text).toBe('top secret');
    expect(got.headers['location']).toBeUndefined();
    const everything = JSON.stringify(got.headers) + got.text;
    for (const leak of [
      settings?.endpoint ?? '',
      'X-Amz',
      'Signature',
      'Credential',
      SHARED_BUCKET,
    ]) {
      expect(everything.toLowerCase()).not.toContain(leak.toLowerCase());
    }
    await wipe(h);
  });

  it('attributes user and agent writes in the event log and the file row', async () => {
    const agentId = ulid();
    await put(h, 'actors/f.txt', 'by the user');
    expect(await eventsFor(h, h.userA, 'actors/f.txt')).toEqual([
      { type: 'shared_file.created', source: 'platform-api', trust: 'user', agent_id: null },
    ]);

    const agent = {
      pool: h.agents,
      store: h.store,
      onOrphan: (key: string, error: unknown) => h.orphans.push({ key, error }),
    };
    await putSharedFile(agent, {
      userId: h.userA,
      path: 'actors/f.txt',
      body: Buffer.from('by the agent'),
      actor: { kind: 'agent', agentId },
      expectedVersion: 1,
    });
    const listed = await json<{ files: FileJson[] }>(
      await call(h, 'a', 'GET', '/v1/shared-files?prefix=actors'),
    );
    expect(listed.files[0]).toMatchObject({
      version: 2,
      last_actor: { kind: 'agent', id: agentId },
    });
    expect(await eventsFor(h, h.userA, 'actors/f.txt')).toEqual([
      { type: 'shared_file.created', source: 'platform-api', trust: 'user', agent_id: null },
      {
        type: 'shared_file.updated',
        source: `agent:${agentId}`,
        trust: 'untrusted',
        agent_id: agentId,
      },
    ]);
    // The user reads the agent's bytes through the API, then takes the file back.
    expect(await (await call(h, 'a', 'GET', '/v1/shared-files/actors/f.txt')).text()).toBe(
      'by the agent',
    );
    await put(h, 'actors/f.txt', 'by the user again');
    const [last] = (await eventsFor(h, h.userA, 'actors/f.txt')).slice(-1);
    expect(last).toMatchObject({ source: 'platform-api', trust: 'user' });
    expect((await rowOf(h, h.userA, 'actors/f.txt')).updated_by).toBe('platform-api');
    await wipe(h);
  });

  it('refuses an agent write that targets another user and keeps users out of each other’s data', async () => {
    const agentId = ulid();
    const agent = { pool: h.agents, store: h.store };
    // computer_service scoped to user A may not create a row for user B (RLS WITH CHECK).
    await expect(
      withUserContext(h.agents, h.userA, (c) =>
        c.query(
          `INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, sha256, updated_by)
           VALUES ($1, $2, 'cross/x.txt', 'k', 1, $3, $4)`,
          [ulid(), h.userB, sha256('x'), `agent:${agentId}`],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    // An agent writing for B lands in B's folder only.
    await putSharedFile(agent, {
      userId: h.userB,
      path: 'cross/agent.txt',
      body: Buffer.from('for b'),
      actor: { kind: 'agent', agentId },
    });
    expect((await call(h, 'a', 'GET', '/v1/shared-files/cross/agent.txt')).status).toBe(
      HTTP.notFound,
    );
    const asB = await call(h, 'b', 'GET', '/v1/shared-files/cross/agent.txt');
    expect(await asB.text()).toBe('for b');
    expect(await rows(h, h.userA, 'cross/%')).toEqual([]);
    await call(h, 'b', 'DELETE', '/v1/shared-files/cross/agent.txt');
  });

  it('streams agent and user writes to the owner within 2 s, attributed to the actor', async () => {
    const agentId = ulid();
    const ws = new WebSocket(h.wsUrl);
    await new Promise((resolve) => ws.once('open', resolve));
    const frames: { type: string; event?: { type: string; source: string; trust: string } }[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(String(d))));
    ws.send(JSON.stringify({ type: 'auth', token: 'good-a' }));
    await waitFor(() => frames.some((f) => f.type === 'ready'), 'ready');

    await put(h, 'live/user.txt', 'x');
    await waitFor(
      () => frames.some((f) => f.event?.type === 'shared_file.created' && f.event.trust === 'user'),
      'user event',
    );
    await putSharedFile(
      { pool: h.agents, store: h.store },
      {
        userId: h.userA,
        path: 'live/agent.txt',
        body: Buffer.from('y'),
        actor: { kind: 'agent', agentId },
      },
    );
    await waitFor(() => frames.some((f) => f.event?.source === `agent:${agentId}`), 'agent event');
    ws.close();
    await wipe(h);
  });

  it('keeps tenants apart on the real store: 404s, independent objects at the same path', async () => {
    await put(h, 'tenant/shared.txt', 'alice');
    const b = await call(h, 'b', 'PUT', '/v1/shared-files/tenant/shared.txt', { body: 'bob' });
    expect(b.status).toBe(HTTP.created);
    const keyA = (await rowOf(h, h.userA, 'tenant/shared.txt')).object_key;
    const keyB = (await rowOf(h, h.userB, 'tenant/shared.txt')).object_key;
    expect(keyA.startsWith(`${h.userA}/`)).toBe(true);
    expect(keyB.startsWith(`${h.userB}/`)).toBe(true);
    expect(keyA).not.toBe(keyB);

    // B cannot touch A's name beyond its own file; A's bytes are unchanged.
    expect(await (await call(h, 'a', 'GET', '/v1/shared-files/tenant/shared.txt')).text()).toBe(
      'alice',
    );
    const missing = await call(h, 'b', 'GET', '/v1/shared-files/tenant/only-a.txt');
    expect(missing.status).toBe(HTTP.notFound);
    await put(h, 'tenant/only-a.txt', 'a');
    for (const [method, path] of [
      ['GET', '/v1/shared-files/tenant/only-a.txt'],
      ['DELETE', '/v1/shared-files/tenant/only-a.txt'],
    ] as const) {
      const res = await call(h, 'b', method, path);
      expect(res.status).toBe(HTTP.notFound);
      expect(await code(res)).toBe('not_found');
    }
    const move = await call(h, 'b', 'POST', '/v1/shared-files:move', {
      body: JSON.stringify({ from: 'tenant/only-a.txt', to: 'tenant/stolen.txt' }),
    });
    expect(move.status).toBe(HTTP.notFound);

    // Deleting B's file leaves A's object alone.
    expect((await call(h, 'b', 'DELETE', '/v1/shared-files/tenant/shared.txt')).status).toBe(
      HTTP.noContent,
    );
    expect(await head(h, keyB)).toBe(HTTP.notFound);
    expect(await head(h, keyA)).toBe(HTTP.ok);
    await wipe(h);
  });

  it('rejects traversal and malformed paths with 400 and writes nothing', async () => {
    const bad = [
      '../escape.txt',
      'a/../../escape.txt',
      '%2e%2e/escape.txt',
      'a/%2E%2E/b.txt',
      '%2Fabsolute.txt',
      'a//b.txt',
      'a/./b.txt',
      'a%5Cb.txt',
      'a%00b.txt',
      'a%0Ab.txt',
      'dir/',
      `${'s'.repeat(256)}.txt`,
      `${Array.from({ length: 33 }, () => 'd').join('/')}`,
      '%E0%A4%A',
    ];
    for (const path of bad) {
      const res = await raw(h, 'PUT', `/v1/shared-files/${path}`, { body: Buffer.from('nope') });
      expect(res.status, path).toBe(HTTP.badRequest);
      expect(JSON.parse(res.text).code, path).toBe('invalid_path');
      for (const method of ['GET', 'DELETE']) {
        expect((await raw(h, method, `/v1/shared-files/${path}`)).status, path).toBe(
          HTTP.badRequest,
        );
      }
    }
    const move = await call(h, 'a', 'POST', '/v1/shared-files:move', {
      body: JSON.stringify({ from: 'x.txt', to: '../x.txt' }),
    });
    expect(move.status).toBe(HTTP.badRequest);
    expect((await raw(h, 'GET', '/v1/shared-files?prefix=../other')).status).toBe(HTTP.badRequest);
    expect(puts).toEqual([]);
    expect(await rows(h, h.userA)).toEqual([]);
  });

  it('stores an NFD path under its NFC name, once', async () => {
    const nfd = 'caf\u0065\u0301/menu.txt';
    const nfc = 'caf\u00e9/menu.txt';
    expect((await put(h, encodeURIComponent(nfd).replace('%2F', '/'), 'v1')).status).toBe(
      HTTP.created,
    );
    const second = await put(h, encodeURIComponent(nfc).replace('%2F', '/'), 'v2');
    expect(second.status).toBe(HTTP.ok);
    const stored = await rows(h, h.userA);
    expect(stored.map((r) => r.path)).toEqual([nfc]);
    expect(stored[0]?.version).toBe(2);
    const got = await call(
      h,
      'a',
      'GET',
      `/v1/shared-files/${encodeURIComponent(nfd).replace('%2F', '/')}`,
    );
    expect(await got.text()).toBe('v2');
    expect(got.headers.get('content-disposition')).toContain("filename*=UTF-8''menu.txt");
    await wipe(h);
  });

  it('serves the folder in every VM state without waking the VM', async () => {
    const vmId = ulid();
    const states = ['starting', 'running', 'paused', 'hibernated', 'archived', 'failed'];
    await withUserContext(h.admin, h.userA, (c) =>
      c.query(
        `INSERT INTO computer.vm (id, user_id, kind, state, image_version)
         VALUES ($1, $2, 'shared', 'running', 'test')`,
        [vmId, h.userA],
      ),
    );
    try {
      for (const state of states) {
        await withUserContext(h.admin, h.userA, (c) =>
          c.query('UPDATE computer.vm SET state = $2 WHERE id = $1', [vmId, state]),
        );
        const path = `vm/${state}.txt`;
        expect((await put(h, path, state)).status, state).toBe(HTTP.created);
        expect(await (await call(h, 'a', 'GET', `/v1/shared-files/${path}`)).text()).toBe(state);
        const listed = await json<{ files: FileJson[] }>(
          await call(h, 'a', 'GET', '/v1/shared-files?prefix=vm'),
        );
        expect(listed.files.map((f) => f.path)).toContain(path);
        expect((await call(h, 'a', 'DELETE', `/v1/shared-files/${path}`)).status).toBe(
          HTTP.noContent,
        );
      }
    } finally {
      await withUserContext(h.admin, h.userA, (c) =>
        c.query('DELETE FROM computer.vm WHERE id = $1', [vmId]),
      );
    }
    expect(computerCalls).not.toHaveBeenCalled();
  });
});

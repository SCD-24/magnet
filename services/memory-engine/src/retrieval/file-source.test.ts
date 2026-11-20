import { Readable } from 'node:stream';
import { FILE_INDEX_MAX_BYTES, PDF_INDEX_MAX_BYTES } from '@magnet/api-contract/retrieval';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { batchLoader, byteCap, fileScope, prepareFile, readCapped } from './file-source.js';
import type { PreparedFile } from './file-source.js';
import { recordingStore } from './files-harness.js';
import type { Db } from './sources.js';

const USER = '01JCW8Q5ZK3V7M2N4P6R8T0W9A';
const AGENT = '01JCW8Q5ZK3V7M2N4P6R8T0W9B';
const THREAD = '01JCW8Q5ZK3V7M2N4P6R8T0W9C';
const FILE = '01JCW8Q5ZK3V7M2N4P6R8T0W9D';
const KEY = `shared/${USER}/${FILE}`;
const SHA = 'ab'.repeat(32);
const AT = new Date('2026-01-01T00:00:00Z');

/** A pool whose one client answers the file-row read with `rows` and every other statement empty. */
function fakePool(rows: object[]): pg.Pool {
  const client = {
    query: async (text: string) => ({ rows: text.includes('object_key') ? rows : [] }),
    release: () => undefined,
  };
  return { connect: async () => client } as unknown as pg.Pool;
}

const row = (over: Record<string, unknown> = {}) => ({
  id: FILE,
  path: 'docs/a.txt',
  object_key: KEY,
  size_bytes: 5,
  content_type: 'text/plain',
  sha256: SHA,
  updated_at: AT,
  ...over,
});

describe('fileScope', () => {
  it.each([
    [`agents/${AGENT}/notes.md`, 'agent_folder', AGENT, null, []],
    [`agents/${AGENT}/deep/er/x.txt`, 'agent_folder', AGENT, null, []],
    [`uploads/${THREAD}/a.pdf`, 'upload', null, THREAD, ['web']],
    ['docs/a.txt', 'shared', null, null, ['web']],
    ['a.txt', 'shared', null, null, ['web']],
    ['agents/not-a-ulid/a.txt', 'shared', null, null, ['web']],
    [`agents/${AGENT.toLowerCase()}/a.txt`, 'shared', null, null, ['web']],
    ['uploads/T1/a.txt', 'shared', null, null, ['web']],
    [`agents/${AGENT}`, 'shared', null, null, ['web']],
    [`docs/agents/${AGENT}/a.txt`, 'shared', null, null, ['web']],
  ])('%s -> %s', (path, scope, agentId, threadId, taint) => {
    expect(fileScope(path)).toEqual({ scope, agentId, threadId, taint });
  });
});

describe('byteCap and the limits', () => {
  it('gives a PDF by media type or name the PDF cap and every other file the text cap', () => {
    expect(byteCap('application/pdf', 'a.bin')).toBe(PDF_INDEX_MAX_BYTES);
    expect(byteCap('text/plain', 'docs/A.PDF')).toBe(PDF_INDEX_MAX_BYTES);
    expect(byteCap('text/plain', 'a.txt')).toBe(FILE_INDEX_MAX_BYTES);
  });

  it.each([
    ['a text file over the text cap', row({ size_bytes: FILE_INDEX_MAX_BYTES + 1 })],
    ['a PDF over the PDF cap', row({ path: 'a.pdf', size_bytes: PDF_INDEX_MAX_BYTES + 1 })],
  ])('indexes %s by its path only and never fetches it', async (_name, file) => {
    const store = recordingStore({ [KEY]: 'hello' });
    const out = (await prepareFile(fakePool([file]), store, USER, FILE)) as PreparedFile;
    expect(out.doc).toMatchObject({ text: '', sourcePath: file.path, fileSha256: SHA });
    expect(store.calls).toEqual([]);
  });

  it('indexes by its path only an object longer than its cap, though the row says it is small', async () => {
    const store = recordingStore({ [KEY]: 'x'.repeat(FILE_INDEX_MAX_BYTES + 1) });
    const out = (await prepareFile(fakePool([row()]), store, USER, FILE)) as PreparedFile;
    expect(out.doc.text).toBe('');
    expect(store.calls).toEqual([{ op: 'get', key: KEY }]);
  });

  it('answers gone for a missing row and retry for a store failure', async () => {
    const store = recordingStore({});
    expect(await prepareFile(fakePool([]), store, USER, FILE)).toBe('gone');
    expect(await prepareFile(fakePool([row()]), store, USER, FILE)).toBe('retry');
    store.failGet = true;
    expect(await prepareFile(fakePool([row()]), store, USER, FILE)).toBe('retry');
  });
});

describe('readCapped', () => {
  it('cuts a stream longer than the cap and destroys it', async () => {
    let pulled = 0;
    const stream = Readable.from(
      (function* () {
        for (let i = 0; i < 100; i += 1) {
          pulled += 1;
          yield Buffer.alloc(4, 0x61);
        }
      })(),
    );
    expect(await readCapped(stream, 10)).toBe('over');
    expect(stream.destroyed).toBe(true);
    expect(pulled).toBeLessThan(100);
  });

  it('returns a stream within the cap whole and destroys it', async () => {
    const stream = Readable.from([Buffer.from('abc'), Buffer.from('de')]);
    expect(Buffer.from((await readCapped(stream, 5)) as Uint8Array).toString()).toBe('abcde');
    expect(stream.destroyed).toBe(true);
  });
});

describe('batchLoader', () => {
  const db = (current: object | undefined): Db =>
    ({ query: async () => ({ rows: current ? [current] : [] }) }) as unknown as Db;
  const prepared: PreparedFile = {
    sha256: SHA,
    path: 'docs/a.txt',
    doc: {
      agentId: null,
      scope: 'shared',
      trust: 'untrusted',
      taint: [],
      title: 't',
      text: 'x',
      at: AT,
    },
  };
  const here = { sha256: SHA, path: 'docs/a.txt' };

  it('answers gone for every file without a store, before reading anything', async () => {
    const load = batchLoader(null);
    expect(await load(db(here), 'file', FILE)).toBe('gone');
  });

  it('answers gone, retry, stale or the prepared document', async () => {
    const load = batchLoader(new Map([[FILE, prepared]]));
    expect(await load(db(undefined), 'file', FILE)).toBe('gone');
    expect(await load(db(here), 'file', FILE)).toBe(prepared.doc);
    expect(await load(db({ ...here, sha256: 'cd'.repeat(32) }), 'file', FILE)).toBe('stale');
    expect(await load(db({ ...here, path: 'docs/b.txt' }), 'file', FILE)).toBe('stale');
    expect(await load(db(here), 'file', 'unprepared')).toBe('stale');
    expect(await batchLoader(new Map([[FILE, 'gone']]))(db(here), 'file', FILE)).toBe('stale');
    expect(await batchLoader(new Map([[FILE, 'retry']]))(db(here), 'file', FILE)).toBe('retry');
  });
});

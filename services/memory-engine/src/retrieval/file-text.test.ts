import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TEXT_SNIFF_BYTES, fileText, kindOf, ownsKey } from './file-text.js';

const enc = (s: string) => new TextEncoder().encode(s);
const fixture = (name: string) => new Uint8Array(readFileSync(`test-fixtures/pdf/${name}.pdf`));
const USER = '01JCW0000000000000000USER1';
const OTHER = '01JCW0000000000000000USER2';
const ULID = '01JCW8Q5ZK3V7M2N4P6R8T0W9X';
const AGENT = '01JCW8Q5ZK3V7M2N4P6R8T0W9Y';
const SHA = 'ab'.repeat(32);
const LIMITS = { maxTextBytes: 10, maxPdfBytes: 100 };

describe('kindOf', () => {
  it('reads a PDF by media type, by name and by magic', () => {
    expect(kindOf('application/pdf', 'a.bin', enc('x'))).toBe('pdf');
    expect(kindOf('Application/PDF; charset=x', 'a.bin', enc('x'))).toBe('pdf');
    expect(kindOf('application/octet-stream', 'docs/A.PDF', enc('x'))).toBe('pdf');
    expect(kindOf('application/octet-stream', 'a.bin', enc('%PDF-1.7\n'))).toBe('pdf');
  });

  it('reads UTF-8 without NUL as text', () => {
    expect(kindOf('text/plain', 'a.md', enc('héllo wörld'))).toBe('text');
  });

  it('refuses a head with a NUL or invalid UTF-8', () => {
    expect(kindOf('text/plain', 'a.txt', enc('a\0b'))).toBe('other');
    expect(kindOf('text/plain', 'a.txt', new Uint8Array([0x61, 0xff, 0x62]))).toBe('other');
  });

  it('allows a multi-byte character cut at the end of an 8 KiB head', () => {
    const head = new Uint8Array(TEXT_SNIFF_BYTES + 1).fill(0x61);
    head.set(enc('é'), TEXT_SNIFF_BYTES - 1);
    expect(kindOf('text/plain', 'a.txt', head)).toBe('text');
    expect(kindOf('text/plain', 'a.txt', head.subarray(0, TEXT_SNIFF_BYTES))).toBe('text');
    expect(kindOf('text/plain', 'a.txt', enc('abé').subarray(0, 3))).toBe('other');
  });
});

describe('fileText', () => {
  it('returns the text of a UTF-8 file', async () => {
    expect(await fileText(enc('hello'), 'text', LIMITS)).toEqual({ text: 'hello' });
  });

  it('names why a file gives no text', async () => {
    expect(await fileText(enc('a\0b'), 'text', LIMITS)).toEqual({ skipped: 'not_text' });
    const bad = new Uint8Array([0x61, 0xc3]);
    expect(await fileText(bad, 'text', LIMITS)).toEqual({ skipped: 'not_text' });
    expect(await fileText(enc('  \n'), 'text', LIMITS)).toEqual({ skipped: 'no_text' });
    expect(await fileText(enc('x'), 'other', LIMITS)).toEqual({ skipped: 'not_text' });
  });

  it('refuses a text file or PDF over its size limit', async () => {
    expect(await fileText(enc('12345678901'), 'text', LIMITS)).toEqual({ skipped: 'too_large' });
    expect(await fileText(enc('1234567890'), 'text', LIMITS)).toEqual({ text: '1234567890' });
    const pdf = new Uint8Array(LIMITS.maxPdfBytes + 1);
    expect(await fileText(pdf, 'pdf', LIMITS)).toEqual({ skipped: 'too_large' });
  });

  it('reads the text of a PDF and calls an unreadable one unreadable', async () => {
    const out = await fileText(fixture('text'), 'pdf');
    expect(out).toMatchObject({ text: expect.stringContaining('[page 1]\nQuarterly report') });
    expect(await fileText(fixture('encrypted'), 'pdf')).toEqual({ skipped: 'unreadable' });
  });
});

describe('ownsKey', () => {
  it('accepts each key shape the writers produce for the user', () => {
    expect(ownsKey(USER, `${USER}/${ULID}`)).toBe(true);
    expect(ownsKey(USER, `shared/${USER}/${ULID}`)).toBe(true);
    expect(ownsKey(USER, `shared/${USER}/${AGENT}/${SHA}`)).toBe(true);
  });

  it.each([
    ['another user, plain', `${OTHER}/${ULID}`],
    ['another user, shared', `shared/${OTHER}/${ULID}`],
    ['another user, content-addressed', `shared/${OTHER}/${AGENT}/${SHA}`],
    ['empty', ''],
    ['user id only later in the key', `x/${USER}/${ULID}`],
    ['shared with no user segment', `shared/${ULID}`],
    ['dot-dot escape', `${USER}/../${OTHER}/${ULID}`],
    ['dot segment', `${USER}/./${ULID}`],
    ['empty segment', `${USER}//x`],
    ['fourth segment', `shared/${USER}/${AGENT}/${SHA}/x`],
    ['non-hex last segment', `shared/${USER}/${AGENT}/${'g'.repeat(64)}`],
    ['upper-case hex last segment', `shared/${USER}/${AGENT}/${SHA.toUpperCase()}`],
    ['lower-case ulid', `${USER}/${ULID.toLowerCase()}`],
    ['trailing newline', `${USER}/${ULID}\n`],
    ['checkpoint key', `step-checkpoints/${SHA}`],
  ])('refuses %s', (_name, key) => {
    expect(ownsKey(USER, key)).toBe(false);
  });

  it('treats the user id as a literal and refuses an id that is a path', () => {
    expect(ownsKey('a.c', `abc/${ULID}`)).toBe(false);
    expect(ownsKey('..', `../${ULID}`)).toBe(false);
    expect(ownsKey('', `/${ULID}`)).toBe(false);
  });
});

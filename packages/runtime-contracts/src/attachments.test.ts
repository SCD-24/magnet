import { describe, expect, it } from 'vitest';
import {
  attachmentRefSchema,
  MAX_ATTACHMENTS_PER_MESSAGE,
  messageReceivedSchema,
} from './index.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('message attachments', () => {
  const ref = {
    path: 'uploads/2026/cat.png',
    version: 1,
    sha256: 'a'.repeat(64),
    name: 'cat.png',
    mediaType: 'image/png',
    size: 1234,
  };

  it('parses a message with pinned references and keeps every field', () => {
    const out = messageReceivedSchema.parse({ threadId: ULID, text: 'look', attachments: [ref] });
    expect(out.attachments).toEqual([ref]);
  });

  it('accepts an attachment-only message and old events without the field', () => {
    expect(messageReceivedSchema.safeParse({ threadId: ULID, attachments: [ref] }).success).toBe(
      true,
    );
    expect(
      messageReceivedSchema.safeParse({ threadId: ULID, text: '  ', attachments: [ref] }).success,
    ).toBe(true);
    expect(messageReceivedSchema.parse({ threadId: ULID, text: 'x' }).attachments).toBeUndefined();
  });

  it('refuses a message with neither text nor attachments', () => {
    expect(messageReceivedSchema.safeParse({ threadId: ULID }).success).toBe(false);
    expect(messageReceivedSchema.safeParse({ threadId: ULID, attachments: [] }).success).toBe(
      false,
    );
    expect(
      messageReceivedSchema.safeParse({ threadId: ULID, text: ' ', attachments: [] }).success,
    ).toBe(false);
  });

  it('refuses paths outside uploads/ and malformed references', () => {
    const bad = [
      { path: 'other/a.png' },
      { path: '/uploads/a.png' },
      { path: 'uploads/../secret' },
      { path: 'uploads/' },
      { sha256: 'xyz' },
      { version: 0 },
      { size: -1 },
      { name: '' },
    ];
    for (const patch of bad) {
      expect(attachmentRefSchema.safeParse({ ...ref, ...patch }).success).toBe(false);
    }
  });

  it('accepts source paste only on a text/plain reference under uploads/', () => {
    const paste = {
      ...ref,
      path: 'uploads/2026/note.txt',
      name: 'note.txt',
      mediaType: 'text/plain',
    };
    expect(attachmentRefSchema.parse({ ...paste, source: 'paste' })).toEqual({
      ...paste,
      source: 'paste',
    });
    expect(attachmentRefSchema.safeParse({ ...ref, source: 'paste' }).success).toBe(false);
    expect(
      attachmentRefSchema.safeParse({ ...paste, source: 'paste', path: 'other/note.txt' }).success,
    ).toBe(false);
  });

  it('refuses any source value other than paste', () => {
    for (const source of ['web', 'PASTE', '', null]) {
      expect(attachmentRefSchema.safeParse({ ...ref, source }).success).toBe(false);
    }
  });

  it('leaves a reference without source unchanged', () => {
    expect(attachmentRefSchema.parse(ref)).toEqual(ref);
    expect('source' in attachmentRefSchema.parse(ref)).toBe(false);
  });

  it('caps a message at the maximum number of references', () => {
    const many = (n: number) => Array.from({ length: n }, () => ref);
    const send = (n: number) =>
      messageReceivedSchema.safeParse({ threadId: ULID, attachments: many(n) }).success;
    expect(send(MAX_ATTACHMENTS_PER_MESSAGE)).toBe(true);
    expect(send(MAX_ATTACHMENTS_PER_MESSAGE + 1)).toBe(false);
  });
});

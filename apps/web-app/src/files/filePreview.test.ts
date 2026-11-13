import { TextDecoder as NodeTextDecoder } from 'util';
import {
  MAX_EDIT_BYTES,
  MAX_PREVIEW_BYTES,
  blobType,
  decodeUtf8,
  previewKind,
  readOnlyReason,
  saveType,
} from './filePreview';

describe('previewKind', () => {
  it.each([
    ['notes.txt', '', 'text'],
    ['a/b/data.JSON', '', 'text'],
    ['conf.yaml', '', 'text'],
    ['conf.yml', '', 'text'],
    ['Cargo.toml', '', 'text'],
    ['rows.csv', '', 'text'],
    ['rows.tsv', '', 'text'],
    ['run.log', '', 'text'],
    ['page.html', '', 'text'],
    ['feed.xml', '', 'text'],
    ['site.css', '', 'text'],
    ['app.ts', '', 'text'],
    ['App.tsx', '', 'text'],
    ['main.js', '', 'text'],
    ['View.jsx', '', 'text'],
    ['tool.py', '', 'text'],
    ['lib.rs', '', 'text'],
    ['main.go', '', 'text'],
    ['run.sh', '', 'text'],
    ['q.sql', '', 'text'],
    ['php.ini', '', 'text'],
    ['.env', '', 'text'],
    ['.env.local', '', 'text'],
    ['prod.env', '', 'text'],
    ['README', 'text/plain', 'text'],
    ['README.md', '', 'markdown'],
    ['notes.markdown', 'application/octet-stream', 'markdown'],
    ['doc', 'text/markdown', 'markdown'],
    ['shot.png', '', 'image'],
    ['shot.JPG', '', 'image'],
    ['shot.jpeg', '', 'image'],
    ['anim.gif', '', 'image'],
    ['pic.webp', '', 'image'],
    ['logo.svg', 'text/xml', 'image'],
    ['blob', 'image/png', 'image'],
    ['paper.pdf', '', 'pdf'],
    ['paper', 'application/pdf', 'pdf'],
    ['archive.zip', 'application/zip', 'none'],
    ['data.bin', 'application/octet-stream', 'none'],
    ['noext', '', 'none'],
  ])('%s (%s) is %s', (path, type, kind) => {
    expect(previewKind(path, type)).toBe(kind);
  });

  it('decides by extension before content type', () => {
    expect(previewKind('a.txt', 'application/pdf')).toBe('text');
  });
});

describe('decodeUtf8', () => {
  beforeAll(() => {
    globalThis.TextDecoder = NodeTextDecoder as unknown as typeof TextDecoder;
  });

  it('decodes valid UTF-8 and rejects invalid bytes', () => {
    expect(decodeUtf8(new Uint8Array([0x68, 0xc3, 0xa9]).buffer)).toBe('hé');
    expect(decodeUtf8(new Uint8Array([0xff, 0xfe, 0x00]).buffer)).toBeUndefined();
  });
});

describe('readOnlyReason', () => {
  it.each([
    ['notes.txt', 10, 'text', ''],
    ['README.md', 10, 'markdown', ''],
    ['uploads/t1/a.txt', 10, 'text', 'Chat attachments are read-only'],
    ['big.txt', MAX_EDIT_BYTES + 1, 'text', 'Too large to edit here'],
    ['edge.txt', MAX_EDIT_BYTES, 'text', ''],
    ['pic.png', 10, 'image', 'Not a text file'],
    ['bad.txt', 10, 'none', 'Not a text file'],
  ] as const)('%s', (path, size, kind, reason) => {
    expect(readOnlyReason(path, size, kind)).toBe(reason);
  });

  it('caps previews at 5 MB and edits at 1 MB', () => {
    expect(MAX_PREVIEW_BYTES).toBe(5 * 1024 * 1024);
    expect(MAX_EDIT_BYTES).toBe(1024 * 1024);
  });
});

describe('saveType and blobType', () => {
  it('keeps a real content type and falls back to UTF-8 text', () => {
    expect(saveType('text/markdown')).toBe('text/markdown');
    expect(saveType('')).toBe('text/plain;charset=utf-8');
    expect(saveType('application/octet-stream')).toBe('text/plain;charset=utf-8');
  });

  it('types images and PDFs by extension so the browser can show them', () => {
    expect(blobType('logo.svg', 'application/octet-stream', 'image')).toBe('image/svg+xml');
    expect(blobType('a.jpg', '', 'image')).toBe('image/jpeg');
    expect(blobType('x', 'image/webp', 'image')).toBe('image/webp');
    expect(blobType('p.pdf', 'application/octet-stream', 'pdf')).toBe('application/pdf');
  });
});

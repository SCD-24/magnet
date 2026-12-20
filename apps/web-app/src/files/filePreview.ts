export type PreviewKind = 'text' | 'markdown' | 'image' | 'pdf' | 'none';

const KIB = 1024;
const MIB = KIB * KIB;
const PREVIEW_LIMIT_MIB = 5;
export const MAX_PREVIEW_BYTES = PREVIEW_LIMIT_MIB * MIB;
export const MAX_EDIT_BYTES = MIB;

const TEXT_EXTENSIONS = new Set(
  (
    'txt json yaml yml toml csv tsv log xml html htm css js mjs cjs ts tsx jsx py rs go sh bash ' +
    'zsh sql ini cfg conf env'
  ).split(' '),
);
const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown']);
const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};
const IMAGE_CONTENT_TYPES = new Set(Object.values(IMAGE_TYPES));
const PDF_TYPE = 'application/pdf';
const MARKDOWN_TYPE = 'text/markdown';
const FALLBACK_SAVE_TYPE = 'text/plain;charset=utf-8';
const OCTET_STREAM = 'application/octet-stream';
const UPLOADS_PREFIX = 'uploads/';

export const READ_ONLY = {
  attachment: 'Chat attachments are read-only',
  tooLarge: 'Too large to edit here',
  notText: 'Not a text file',
} as const;

function nameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).toLowerCase();
}

function extensionOf(path: string): string {
  const name = nameOf(path);
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1);
}

function kindOfExtension(path: string): PreviewKind {
  const ext = extensionOf(path);
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'markdown';
  if (TEXT_EXTENSIONS.has(ext) || nameOf(path).startsWith('.env')) return 'text';
  if (ext in IMAGE_TYPES) return 'image';
  return ext === 'pdf' ? 'pdf' : 'none';
}

function kindOfContentType(contentType: string): PreviewKind {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (type === MARKDOWN_TYPE) return 'markdown';
  if (type.startsWith('text/')) return 'text';
  if (IMAGE_CONTENT_TYPES.has(type)) return 'image';
  return type === PDF_TYPE ? 'pdf' : 'none';
}

export function previewKind(path: string, contentType: string): PreviewKind {
  const byExtension = kindOfExtension(path);
  return byExtension === 'none' ? kindOfContentType(contentType) : byExtension;
}

export function decodeUtf8(bytes: ArrayBuffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function isTextKind(kind: PreviewKind): boolean {
  return kind === 'text' || kind === 'markdown';
}

export function readOnlyReason(path: string, size: number, kind: PreviewKind): string {
  if (path.startsWith(UPLOADS_PREFIX)) return READ_ONLY.attachment;
  if (!isTextKind(kind)) return READ_ONLY.notText;
  return size > MAX_EDIT_BYTES ? READ_ONLY.tooLarge : '';
}

export function saveType(contentType: string): string {
  return contentType && contentType !== OCTET_STREAM ? contentType : FALLBACK_SAVE_TYPE;
}

export function blobType(path: string, contentType: string, kind: PreviewKind): string {
  if (kind === 'pdf') return PDF_TYPE;
  return IMAGE_TYPES[extensionOf(path)] ?? contentType;
}

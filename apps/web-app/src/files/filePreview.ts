/** How the viewer shows a file, decided by extension, then by content type. */
export type PreviewKind = 'text' | 'markdown' | 'image' | 'pdf' | 'none';

const KIB = 1024;
const MIB = KIB * KIB;
const PREVIEW_LIMIT_MIB = 5;
/** Largest file the viewer downloads to preview; bigger ones offer only Download. */
export const MAX_PREVIEW_BYTES = PREVIEW_LIMIT_MIB * MIB;
/** Largest text file the editor opens. */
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

/** Read-only notes shown in place of the Edit button. */
export const READ_ONLY = {
  attachment: 'Chat attachments are read-only',
  tooLarge: 'Too large to edit here',
  notText: 'Not a text file',
} as const;

function nameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).toLowerCase();
}

/** Lower-case extension of the file name; '' when it has none. */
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

/**
 * How to preview a file.
 * @param path - the file path; its extension decides first.
 * @param contentType - the downloaded content type, used when the extension is unknown.
 * @returns the preview kind; 'none' when there is no preview.
 */
export function previewKind(path: string, contentType: string): PreviewKind {
  const byExtension = kindOfExtension(path);
  return byExtension === 'none' ? kindOfContentType(contentType) : byExtension;
}

/**
 * Decodes bytes as UTF-8, refusing anything that is not valid UTF-8.
 * @param bytes - the file contents.
 * @returns the text, or undefined when the bytes are not valid UTF-8.
 */
export function decodeUtf8(bytes: ArrayBuffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** Whether a preview kind is text the editor can open. */
export function isTextKind(kind: PreviewKind): boolean {
  return kind === 'text' || kind === 'markdown';
}

/**
 * Why a file cannot be edited here.
 * @param path - the file path; chat attachments (under uploads/) are read-only.
 * @param size - the file size in bytes.
 * @param kind - the resolved preview kind ('none' for text that is not valid UTF-8).
 * @returns the note to show, or '' when the file can be edited.
 */
export function readOnlyReason(path: string, size: number, kind: PreviewKind): string {
  if (path.startsWith(UPLOADS_PREFIX)) return READ_ONLY.attachment;
  if (!isTextKind(kind)) return READ_ONLY.notText;
  return size > MAX_EDIT_BYTES ? READ_ONLY.tooLarge : '';
}

/**
 * Content type of a saved text file: the downloaded one, or UTF-8 plain text when it had none.
 * @param contentType - the type the file was downloaded with.
 * @returns the type to upload with.
 */
export function saveType(contentType: string): string {
  return contentType && contentType !== OCTET_STREAM ? contentType : FALLBACK_SAVE_TYPE;
}

/**
 * Content type of the blob URL for an image or PDF, so the browser shows it even when the file was
 * served as bytes.
 * @param path - the file path.
 * @param contentType - the downloaded content type.
 * @param kind - 'image' or 'pdf'.
 * @returns the type for the blob.
 */
export function blobType(path: string, contentType: string, kind: PreviewKind): string {
  if (kind === 'pdf') return PDF_TYPE;
  return IMAGE_TYPES[extensionOf(path)] ?? contentType;
}

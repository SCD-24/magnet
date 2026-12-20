import { neutralisePlatformMark } from '@magnet/runtime-contracts';
import type { AttachmentRef } from '@magnet/runtime-contracts';

export const PASTE_SOURCE = 'paste';
const LEADING_SLASH = /^\//;
const PASTE_CONTENT_TYPE = 'text/plain';

function isPlainText(contentType: unknown): boolean {
  if (typeof contentType !== 'string') return false;
  return (contentType.split(';')[0] ?? '').trim().toLowerCase() === PASTE_CONTENT_TYPE;
}

export function pasteRefsOf(attachments: readonly AttachmentRef[] | undefined): AttachmentRef[] {
  return (attachments ?? []).filter((ref) => ref.source === PASTE_SOURCE);
}

function callSha256(input: unknown): string | undefined {
  const sha = (input as { [key: string]: unknown } | null | undefined)?.['sha256'];
  return typeof sha === 'string' ? sha : undefined;
}

export function pastedText(
  pasteRefs: readonly AttachmentRef[],
  input: unknown,
  body: { [key: string]: unknown } | undefined,
  raw: string,
): string | undefined {
  if (body === undefined || 'error' in body || typeof body['text'] !== 'string') return undefined;
  const { path, version } = body;
  if (typeof path !== 'string') return undefined;
  if (!isPlainText(body['content_type'])) return undefined;
  const sha256 = callSha256(input);
  const pinned = pasteRefs.some(
    (ref) =>
      ref.path === path.replace(LEADING_SLASH, '') &&
      ref.version === version &&
      ref.sha256 === sha256,
  );
  return pinned ? neutralisePlatformMark(raw) : undefined;
}

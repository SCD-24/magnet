/** Pasted-text attachments: the user's own words, trusted like typed text when viewed exactly as pinned. */
import { neutralisePlatformMark } from '@magnet/runtime-contracts';
import type { AttachmentRef } from '@magnet/runtime-contracts';

/** Source label of a pasted-text attachment (see attachmentRefSchema). */
export const PASTE_SOURCE = 'paste';
/** The leading slash a view result's path carries and a reference's path does not. */
const LEADING_SLASH = /^\//;
/** The only content type a pasted-text page may declare (see attachmentRefSchema). */
const PASTE_CONTENT_TYPE = 'text/plain';

/** Whether a page's declared content type, parameters and case aside, is text/plain. */
function isPlainText(contentType: unknown): boolean {
  if (typeof contentType !== 'string') return false;
  return (contentType.split(';')[0] ?? '').trim().toLowerCase() === PASTE_CONTENT_TYPE;
}

/**
 * The paste references of a step input's attachments: those of the message that started the task.
 * The runtime strips `source` from references a task inherits, so only its own message's remain.
 * @param attachments - the step input's attachments, if any.
 * @returns the references with source 'paste'.
 */
export function pasteRefsOf(attachments: readonly AttachmentRef[] | undefined): AttachmentRef[] {
  return (attachments ?? []).filter((ref) => ref.source === PASTE_SOURCE);
}

/** The sha256 argument of a view call, when it is a string. */
function callSha256(input: unknown): string | undefined {
  const sha = (input as { [key: string]: unknown } | null | undefined)?.['sha256'];
  return typeof sha === 'string' ? sha : undefined;
}

/**
 * The content of a view's text result as the user's own words, or undefined when it is not one.
 * Trusted only when the result is a text page (a string `text`, no `error`) that declares
 * `content_type` text/plain (the runtime's own label of the stored row, so a page that names
 * another type, or none, is not a paste) and whose path and version equal a paste reference's and the call's sha256 equals that reference's: the runtime checked
 * the sha256 against the bytes, and the result's path and version against the current row. The
 * platform marker is neutralised, so the text cannot pass for a platform note.
 * @param pasteRefs - the paste references of the task's own message.
 * @param input - the view call's model input.
 * @param body - the result's JSON object, if it is one.
 * @param raw - the result text.
 * @returns the content to show unwrapped, or undefined.
 */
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

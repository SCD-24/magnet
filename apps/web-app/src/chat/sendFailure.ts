import { ApiError, describeApiError } from '../api';

const HTTP_CONFLICT = 409;

/** What the thread says once a post was refused because the chat is archived. */
export const ARCHIVED_CHAT_TEXT = 'This chat is archived';

/**
 * Whether a post was refused because its 1:1 thread is archived (409 `thread_archived`).
 * @param error - the thrown value.
 * @returns true only for that refusal.
 */
export function isThreadArchived(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === HTTP_CONFLICT &&
    error.reason === 'thread_archived'
  );
}

/**
 * The sentence for a failed post: the archived chat's own, else the API's.
 * @param error - the thrown value.
 * @returns text safe to show.
 */
export function sendErrorText(error: unknown): string {
  return isThreadArchived(error) ? `${ARCHIVED_CHAT_TEXT}.` : describeApiError(error);
}

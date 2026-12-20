import { ApiError, describeApiError } from '../api';

const HTTP_CONFLICT = 409;

export const ARCHIVED_CHAT_TEXT = 'This chat is archived';

export function isThreadArchived(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === HTTP_CONFLICT &&
    error.reason === 'thread_archived'
  );
}

export function sendErrorText(error: unknown): string {
  return isThreadArchived(error) ? `${ARCHIVED_CHAT_TEXT}.` : describeApiError(error);
}

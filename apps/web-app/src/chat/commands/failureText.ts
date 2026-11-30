import { ApiError, describeApiError } from '../../api';

/**
 * The sentence for a failed command: the API error's own when it names one.
 * @param error - the thrown value.
 * @param fallback - shown when the error has no specific sentence (the API's generic one speaks of sending a message).
 * @returns text safe to show.
 */
export function failureText(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.code !== 'unknown') return describeApiError(error);
  return fallback;
}
